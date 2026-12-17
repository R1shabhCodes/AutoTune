"""
engine/integrations/validation.py
Security validation for external endpoints to prevent SSRF (Server-Side Request Forgery)
and sanitize incoming configurations.
"""
import ipaddress
import socket
import urllib.parse
from typing import Tuple, Optional


# Disallowed hosts and cloud metadata endpoints
BLOCKED_HOSTNAMES = {
    "169.254.169.254",       # AWS/GCP/Azure link-local instance metadata
    "metadata.google.internal",
    "metadata.internal",
    "100.100.100.200",       # Alibaba Cloud metadata
}


LOCALHOST_HOSTNAMES = {"localhost", "localhost.", "ip6-localhost", "ip6-loopback"}


def _default_allow_localhost() -> bool:
    """Default to disabling localhost access in hosted environments."""
    from engine.security import is_hosted_environment
    return not is_hosted_environment()


def _check_ip_safety(
    ip: ipaddress._BaseAddress,
    hostname: str,
    allow_localhost: bool,
) -> Optional[str]:
    """Validate a single parsed IPv4/IPv6 address against SSRF rules."""
    mapped = getattr(ip, "ipv4_mapped", None)
    if mapped is not None:
        mapped_err = _check_ip_safety(mapped, hostname, allow_localhost)
        if mapped_err:
            return mapped_err

    if ip.is_link_local:
        return f"Access to link-local IP '{ip}' is forbidden (SSRF protection)."
    if ip.is_multicast:
        return f"Access to multicast IP '{ip}' is forbidden."
    if ip.is_reserved or ip.is_unspecified:
        return f"Access to reserved or unspecified IP '{ip}' is forbidden."
    if not allow_localhost and (ip.is_loopback or ip.is_private or not ip.is_global):
        return f"Access to internal network IP '{ip}' (via '{hostname}') is disabled."
    return None


def resolve_and_validate_url(
    url: str,
    allow_localhost: Optional[bool] = None,
    resolve_dns: bool = True,
) -> Tuple[bool, str, Optional[str]]:
    """
    Validates that a URL is well-formed, uses http/https, and does not target
    dangerous cloud metadata or forbidden internal IP ranges.
    Returns `(is_safe, message, pinned_ip)` where `pinned_ip` is the validated
    IP string to pin at connection time (when `resolve_dns` is True or IP is literal).
    """
    if allow_localhost is None:
        allow_localhost = _default_allow_localhost()
    if not url or not isinstance(url, str):
        return False, "URL must be a non-empty string.", None

    try:
        parsed = urllib.parse.urlparse(url.strip())
    except Exception as e:
        return False, f"Invalid URL format: {str(e)}", None

    if parsed.scheme not in ("http", "https"):
        return False, f"Unsupported scheme '{parsed.scheme}'. Only http and https are permitted.", None

    hostname = parsed.hostname
    if not hostname:
        return False, "URL must contain a valid hostname.", None

    hostname_lower = hostname.lower()

    if hostname_lower in BLOCKED_HOSTNAMES:
        return False, f"Access to cloud metadata endpoint '{hostname}' is strictly forbidden.", None

    if not allow_localhost and (
        hostname_lower in LOCALHOST_HOSTNAMES or hostname_lower.endswith(".localhost")
    ):
        return False, f"Access to localhost hostname '{hostname}' is disabled.", None

    # Parse IP addresses if given directly
    pinned_ip: Optional[str] = None
    is_literal_ip = False
    try:
        ip = ipaddress.ip_address(hostname)
        is_literal_ip = True
        ip_err = _check_ip_safety(ip, hostname, allow_localhost)
        if ip_err:
            return False, ip_err, None
        pinned_ip = str(ip)
    except ValueError:
        # Hostname is a domain name
        pass

    if resolve_dns and not is_literal_ip:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        try:
            addr_infos = socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
        except OSError as exc:
            return False, f"DNS resolution failed for '{hostname}': {exc}", None

        if not addr_infos:
            return False, f"DNS resolution returned no addresses for '{hostname}'.", None

        resolved_ips = []
        for info in addr_infos:
            sockaddr = info[4]
            if not sockaddr:
                continue
            resolved_ip_str = sockaddr[0].split("%")[0]
            try:
                resolved_ip = ipaddress.ip_address(resolved_ip_str)
            except ValueError:
                return False, f"Invalid resolved IP '{resolved_ip_str}' for '{hostname}'.", None
            ip_err = _check_ip_safety(resolved_ip, hostname, allow_localhost)
            if ip_err:
                return False, ip_err, None
            resolved_ips.append(resolved_ip)

        if not resolved_ips:
            return False, f"DNS resolution returned no usable addresses for '{hostname}'.", None

        # Prefer IPv4 when available for broad socket compatibility, otherwise first validated IP
        ipv4_candidates = [str(r) for r in resolved_ips if r.version == 4]
        pinned_ip = ipv4_candidates[0] if ipv4_candidates else str(resolved_ips[0])

    return True, "URL is safe.", pinned_ip


def is_safe_external_url(
    url: str,
    allow_localhost: Optional[bool] = None,
    resolve_dns: bool = False,
) -> Tuple[bool, str]:
    """
    Validates that a URL is well-formed, uses http/https, and does not target
    dangerous cloud metadata or forbidden internal IP ranges.
    When `allow_localhost` is None, defaults to False in hosted environments and
    True in local development.
    When `resolve_dns` is True, resolves DNS and checks all returned IPs.
    """
    ok, msg, _ = resolve_and_validate_url(
        url,
        allow_localhost=allow_localhost,
        resolve_dns=resolve_dns,
    )
    return ok, msg

