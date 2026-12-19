// SSRF guard unit tests — runs under Node's native type stripping:
//   npm test   (node --test src/core/netguard.test.ts)
// Mirrors src-tauri/tests/ssrf_guard.rs; keep the two ranges in sync.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  parseIpv4,
  parseIpv6,
  isIpLiteral,
  blockedIpString,
  blockedHostname,
  checkTargetUrl,
} from "./netguard.ts";

test("parseIpv4 is strict", () => {
  assert.deepEqual(parseIpv4("1.2.3.4"), [1, 2, 3, 4]);
  assert.deepEqual(parseIpv4("255.255.255.255"), [255, 255, 255, 255]);
  assert.equal(parseIpv4("256.1.1.1"), null);
  assert.equal(parseIpv4("1.2.3"), null);
  assert.equal(parseIpv4("1.2.3.4.5"), null);
  assert.equal(parseIpv4("010.1.1.1"), null); // leading zeros: octal ambiguity → reject
  assert.equal(parseIpv4("1.2.3.4 "), null);
  assert.equal(parseIpv4(""), null);
  assert.equal(parseIpv4("localhost"), null);
});

test("parseIpv6 handles compression and embedded v4", () => {
  assert.deepEqual(parseIpv6("::1"), [0, 0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(parseIpv6("::"), [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(parseIpv6("2001:4860:4860::8888"), [
    0x2001, 0x4860, 0x4860, 0, 0, 0, 0, 0x8888,
  ]);
  assert.deepEqual(parseIpv6("::ffff:127.0.0.1"), [0, 0, 0, 0, 0, 0xffff, 0x7f00, 0x0001]);
  assert.deepEqual(parseIpv6("[fe80::1]"), [0xfe80, 0, 0, 0, 0, 0, 0, 1]); // brackets ok
  assert.equal(parseIpv6("1:2:3:4:5:6:7:8:9"), null); // nine groups
  assert.equal(parseIpv6("1::2::3"), null); // double ::
  assert.equal(parseIpv6("12345::1"), null); // over-long group
  assert.equal(parseIpv6("gggg::1"), null); // non-hex
});

test("isIpLiteral", () => {
  assert.ok(isIpLiteral("127.0.0.1"));
  assert.ok(isIpLiteral("::1"));
  assert.ok(isIpLiteral("[::ffff:1.2.3.4]"));
  assert.ok(!isIpLiteral("example.com"));
  assert.ok(!isIpLiteral("localhost"));
});

test("blockedIpString: every rejected v4 range", () => {
  const blocked = [
    "0.0.0.0", "0.255.255.255", // 0/8
    "10.0.0.1", "10.255.255.255", // 10/8
    "100.64.0.1", "100.127.255.255", // CGNAT
    "127.0.0.1", "127.1.1.1", // loopback
    "169.254.169.254", "169.254.0.1", // link-local + metadata
    "172.16.0.1", "172.31.255.255", // 172.16/12
    "192.0.0.1", // IETF assignments
    "192.0.2.1", // TEST-NET-1
    "192.168.0.1", "192.168.255.255", // 192.168/16
    "198.18.0.1", "198.19.255.255", // benchmarking
    "198.51.100.1", // TEST-NET-2
    "203.0.113.1", // TEST-NET-3
    "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255", // mcast/reserved
  ];
  for (const ip of blocked) assert.ok(blockedIpString(ip), `${ip} should be blocked`);
});

test("blockedIpString: public v4 stays allowed (boundaries)", () => {
  const allowed = [
    "1.1.1.1", "8.8.8.8", "93.184.216.34",
    "100.63.255.255", "100.128.0.0", // just outside CGNAT
    "172.15.255.255", "172.32.0.0", // just outside 172.16/12
    "198.17.255.255", "198.20.0.0", // just outside benchmarking
    "203.0.112.255", // just outside TEST-NET-3
    "223.255.255.255", // just below multicast
  ];
  for (const ip of allowed) assert.equal(blockedIpString(ip), null, `${ip} should be allowed`);
});

test("blockedIpString: v6 ranges incl. embedded-v4 transition forms", () => {
  const blocked = [
    "::", "::1",
    "fe80::1",
    "fd00::1", "fd12:3456::1", // ULA fc00::/7
    "fec0::1", // deprecated site-local
    "ff02::1", // multicast
    "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:169.254.169.254", // mapped
    "::127.0.0.1", "::192.168.1.1", // v4-compatible
    "64:ff9b::127.0.0.1", "64:ff9b::a00:a01", // NAT64 → 10.0.10.1
    "2002:7f00:1::", // 6to4 → 127.0.0.1
  ];
  for (const ip of blocked) assert.ok(blockedIpString(ip), `${ip} should be blocked`);
  const allowed = [
    "2001:4860:4860::8888", "2606:4700::1111",
    "::ffff:8.8.8.8", // mapped PUBLIC v4 must pass
    "64:ff9b::8.8.8.8", // NAT64 public v4 must pass
    "2002:0808:0808::", // 6to4 public v4 must pass
    "fb00::1", // NOT ULA: fc00::/7 ends at fdff
  ];
  for (const ip of allowed) assert.equal(blockedIpString(ip), null, `${ip} should be allowed`);
});

test("blockedIpString fails closed on garbage", () => {
  assert.ok(blockedIpString("not-an-ip"));
  assert.ok(blockedIpString(""));
});

test("blockedHostname", () => {
  assert.ok(blockedHostname("localhost"));
  assert.ok(blockedHostname("LOCALHOST."));
  assert.ok(blockedHostname("foo.localhost"));
  assert.ok(blockedHostname("printer.local"));
  assert.ok(blockedHostname("bigmac.home.arpa"));
  assert.ok(blockedHostname("broadcasthost"));
  assert.equal(blockedHostname("example.com"), null);
  assert.equal(blockedHostname("localhost.example.com"), null);
  assert.equal(blockedHostname("local"), null); // single label: DNS gate still applies
});

test("checkTargetUrl: scheme, names, literals", () => {
  assert.equal(checkTargetUrl("file:///etc/passwd").ok, false);
  assert.equal(checkTargetUrl("javascript:alert(1)").ok, false);
  assert.equal(checkTargetUrl("not a url").ok, false);
  const ok = checkTargetUrl("https://example.com/page");
  assert.ok(ok.ok);
  for (const bad of [
    "http://127.0.0.1:8080/admin",
    "http://[::1]/x",
    "http://localhost/",
    "http://myprinter.local/",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.1/",
    "http://192.168.1.1/",
    "http://[::ffff:127.0.0.1]/",
  ]) {
    const r = checkTargetUrl(bad);
    assert.equal(r.ok, false, `${bad} should be blocked`);
    if (!r.ok) assert.match(r.reason, /blocked|bad url/);
  }
});