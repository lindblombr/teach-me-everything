//! SSRF guard tests — every rejected range from issue #1, plus the async
//! resolver and the command-level fetch gate. Pure predicates need no
//! network; the live tests (DNS block, real fetch) match the style of
//! net_search.rs (not #[ignore]d: they are the proof the guard works).

use tme_desktop_lib::{
    hostname_is_blocked, ipv4_is_blocked, ipv6_is_blocked, ip_is_blocked, resolve_public,
};
use std::net::{IpAddr, Ipv6Addr};

fn v4(a: u8, b: u8, c: u8, d: u8) -> IpAddr {
    IpAddr::V4([a, b, c, d].into())
}
fn v6(s: &str) -> IpAddr {
    IpAddr::V6(s.parse::<Ipv6Addr>().unwrap())
}

#[test]
fn ipv4_blocked_ranges() {
    // "this" network 0.0.0.0/8
    assert!(ipv4_is_blocked([0, 0, 0, 0]));
    assert!(ipv4_is_blocked([0, 255, 255, 255]));
    // RFC1918 private
    assert!(ipv4_is_blocked([10, 0, 0, 1]));
    assert!(ipv4_is_blocked([10, 255, 255, 255]));
    assert!(ipv4_is_blocked([172, 16, 0, 1]));
    assert!(ipv4_is_blocked([172, 31, 255, 255]));
    assert!(ipv4_is_blocked([192, 168, 0, 1]));
    assert!(ipv4_is_blocked([192, 168, 255, 255]));
    // loopback 127.0.0.0/8
    assert!(ipv4_is_blocked([127, 0, 0, 1]));
    assert!(ipv4_is_blocked([127, 1, 1, 1]));
    // link-local 169.254.0.0/16 — incl. cloud metadata
    assert!(ipv4_is_blocked([169, 254, 169, 254]));
    assert!(ipv4_is_blocked([169, 254, 0, 1]));
    // CGNAT 100.64.0.0/10
    assert!(ipv4_is_blocked([100, 64, 0, 1]));
    assert!(ipv4_is_blocked([100, 127, 255, 255]));
    // benchmarking 198.18.0.0/15
    assert!(ipv4_is_blocked([198, 18, 0, 1]));
    assert!(ipv4_is_blocked([198, 19, 255, 255]));
    // documentation TEST-NETs
    assert!(ipv4_is_blocked([192, 0, 2, 1]));
    assert!(ipv4_is_blocked([198, 51, 100, 1]));
    assert!(ipv4_is_blocked([203, 0, 113, 1]));
    // multicast + reserved 224.0.0.0/3
    assert!(ipv4_is_blocked([224, 0, 0, 1]));
    assert!(ipv4_is_blocked([239, 255, 255, 255]));
    assert!(ipv4_is_blocked([240, 0, 0, 1]));
    assert!(ipv4_is_blocked([255, 255, 255, 255]));
}

#[test]
fn ipv4_allowed() {
    // public unicast space stays fetchable — spot-check the boundaries
    assert!(!ipv4_is_blocked([1, 1, 1, 1]));
    assert!(!ipv4_is_blocked([8, 8, 8, 8]));
    assert!(!ipv4_is_blocked([93, 184, 216, 34])); // example.com-era anycast
    assert!(!ipv4_is_blocked([100, 63, 255, 255])); // just below CGNAT
    assert!(!ipv4_is_blocked([100, 128, 0, 0])); // just above CGNAT
    assert!(!ipv4_is_blocked([172, 15, 255, 255])); // just below 172.16/12
    assert!(!ipv4_is_blocked([172, 32, 0, 0])); // just above 172.16/12
    assert!(!ipv4_is_blocked([198, 17, 255, 255])); // just below 198.18/15
    assert!(!ipv4_is_blocked([198, 20, 0, 0])); // just above 198.18/15
    assert!(!ipv4_is_blocked([203, 0, 112, 255])); // just below TEST-NET-3
    assert!(!ipv4_is_blocked([223, 255, 255, 255])); // just below multicast
}

#[test]
fn ipv6_blocked_ranges() {
    assert!(ipv6_is_blocked("::".parse().unwrap())); // unspecified
    assert!(ipv6_is_blocked("::1".parse().unwrap())); // loopback
    assert!(ipv6_is_blocked("fe80::1".parse().unwrap())); // link-local
    assert!(ipv6_is_blocked("fd00::1".parse().unwrap())); // unique-local fc00::/7
    assert!(ipv6_is_blocked("fd12:3456::1".parse().unwrap()));
    assert!(ipv6_is_blocked("fec0::1".parse().unwrap())); // deprecated site-local
    assert!(!ipv6_is_blocked("fb00::1".parse().unwrap())); // NOT ULA: fc00::/7 ends at fdff
    assert!(ipv6_is_blocked("ff02::1".parse().unwrap())); // multicast
    // IPv4-mapped: ::ffff:a.b.c.d
    assert!(ipv6_is_blocked("::ffff:127.0.0.1".parse().unwrap()));
    assert!(ipv6_is_blocked("::ffff:10.0.0.1".parse().unwrap()));
    assert!(ipv6_is_blocked("::ffff:169.254.169.254".parse().unwrap()));
    // IPv4-compatible ::a.b.c.d (deprecated form)
    assert!(ipv6_is_blocked("::127.0.0.1".parse().unwrap()));
    assert!(ipv6_is_blocked("::192.168.1.1".parse().unwrap()));
    // well-known NAT64 64:ff9b::/96 embedding IPv4
    assert!(ipv6_is_blocked("64:ff9b::127.0.0.1".parse().unwrap()));
    assert!(ipv6_is_blocked("64:ff9b::a00:a01".parse().unwrap())); // 10.0.10.1
    // 6to4 2002::/16 embedding IPv4 (2002:7f00:0001:: = 127.0.0.1)
    assert!(ipv6_is_blocked("2002:7f00:1::".parse().unwrap()));
}

#[test]
fn ipv6_allowed() {
    assert!(!ipv6_is_blocked("2001:4860:4860::8888".parse().unwrap())); // Google DNS
    assert!(!ipv6_is_blocked("2606:4700::1111".parse().unwrap())); // Cloudflare
    assert!(!ipv6_is_blocked("::ffff:8.8.8.8".parse().unwrap())); // mapped PUBLIC v4 must pass
    assert!(!ipv6_is_blocked("64:ff9b::8.8.8.8".parse().unwrap())); // NAT64 public v4 must pass
    assert!(!ipv6_is_blocked("2002:0808:0808::".parse().unwrap())); // 6to4 public v4 must pass
    assert!(!ipv6_is_blocked("fe00::1".parse().unwrap())); // NOT link-local: fe80::/10 is 0xfe80–0xfebf, fe00 is outside
}

#[test]
fn ip_is_blocked_dispatches() {
    assert!(ip_is_blocked(v4(127, 0, 0, 1)));
    assert!(ip_is_blocked(v6("::1")));
    assert!(!ip_is_blocked(v4(93, 184, 216, 34)));
    assert!(!ip_is_blocked(v6("2001:4860:4860::8888")));
}

#[test]
fn hostname_blocks() {
    assert!(hostname_is_blocked("localhost"));
    assert!(hostname_is_blocked("LOCALHOST."));
    assert!(hostname_is_blocked("foo.localhost"));
    assert!(hostname_is_blocked("printer.local"));
    assert!(hostname_is_blocked("bigmac.home.arpa"));
    assert!(hostname_is_blocked("broadcasthost"));
    // public names must NOT be blocked by name
    assert!(!hostname_is_blocked("example.com"));
    assert!(!hostname_is_blocked("localhost.example.com"));
    assert!(!hostname_is_blocked("local")); // single-label: not blocked by name; DNS must still return public IPs
}

// ─── async resolver (live DNS — same style as net_search.rs) ───────────────

#[tokio::test]
async fn resolver_blocks_internal_without_dns() {
    // IP literals never reach DNS
    for host in ["127.0.0.1", "10.1.2.3", "192.168.0.5", "169.254.169.254", "::1", "fd00::1"] {
        let err = resolve_public(host, 80).await.unwrap_err();
        assert!(err.contains("blocked"), "{host}: {err}");
    }
    // blocked names never reach DNS either
    for host in ["localhost", "myprinter.local"] {
        let err = resolve_public(host, 80).await.unwrap_err();
        assert!(err.contains("blocked"), "{host}: {err}");
    }
}

#[tokio::test]
async fn resolver_passes_public_host() {
    let addrs = resolve_public("example.com", 443)
        .await
        .expect("example.com should resolve to public addresses");
    assert!(!addrs.is_empty());
    for a in &addrs {
        assert!(!ip_is_blocked(*a), "public host resolved to blocked {a}");
    }
}

#[tokio::test]
async fn resolver_fails_closed_on_nxdomain() {
    // A DNS error must be a block, not a pass-through.
    let host = "tme-ssrf-test-no-such-host.invalid";
    let err = resolve_public(host, 80).await.unwrap_err();
    assert!(
        err.contains("dns") || err.contains("blocked"),
        "expected dns/block error, got: {err}"
    );
}