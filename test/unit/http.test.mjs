import test from "node:test";
import assert from "node:assert/strict";
import { safeReturnPath, cookieValue } from "../../src/http.js";

for (const bad of ["https://evil.example", "//evil.example", "/\\evil.example", "javascript:alert(1)", "", "/\t/evil.example", "/a\nb"])
    test(`safeReturnPath rejects ${JSON.stringify(bad)}`, () => assert.equal(safeReturnPath(bad), "/scores"));
test("safeReturnPath keeps site paths", () => assert.equal(safeReturnPath("/j/abc?x=1"), "/j/abc?x=1"));
test("safeReturnPath refuses non-strings", () => assert.equal(safeReturnPath(undefined), "/scores"));
test("safeReturnPath refuses over 512 chars", () => {
    assert.equal(safeReturnPath("/" + "a".repeat(511)).length, 512);
    assert.equal(safeReturnPath("/" + "a".repeat(512)), "/scores");
});

test("cookieValue finds one cookie among several", () => {
    const req = new Request("http://x/", { headers: { Cookie: "a=1; ploq_session=tok-1_2; b=3" } });
    assert.equal(cookieValue(req, "ploq_session"), "tok-1_2");
    assert.equal(cookieValue(req, "missing"), null);
});

// --- names: line and paragraph separators --------------------------------------------
import { cleanName, clientIp, ipv6Prefix64 } from "../../src/http.js";

test("cleanName drops U+2028/U+2029 (they break lines in confirmation prompts)", () => {
    assert.equal(cleanName("Mall\u2028ory\u2029 Owner", 40), "Mallory Owner");
});

// --- rate-limit keys: an IPv6 address counts by its /64 ---------------------------------
test("ipv6Prefix64 keeps the first four groups, expanding ::", () => {
    assert.equal(ipv6Prefix64("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
    assert.equal(ipv6Prefix64("2001:DB8:0001:0002::ffff"), "2001:db8:1:2::/64");
    assert.equal(ipv6Prefix64("2001:db8::1"), "2001:db8:0:0::/64");
    assert.equal(ipv6Prefix64("::1"), "0:0:0:0::/64");
    assert.equal(ipv6Prefix64("fe80::1%eth0"), "fe80:0:0:0::/64");
});
test("ipv6Prefix64: IPv4-mapped gives the IPv4 address; junk comes back unchanged", () => {
    assert.equal(ipv6Prefix64("::ffff:198.51.100.7"), "198.51.100.7");
    assert.equal(ipv6Prefix64("::ffff:c633:6407"), "198.51.100.7");
    assert.equal(ipv6Prefix64("0:0:0:0:0:ffff:198.51.100.7"), "198.51.100.7");
    assert.equal(ipv6Prefix64("64:ff9b::198.51.100.7"), "64:ff9b:0:0::/64");
    for (const junk of ["1::2::3", "1:2:3:4:5:6:7:8:9", "12345::", "g::1", "1:2:3", "::ffff:1.2.3.999"]) {
        assert.equal(ipv6Prefix64(junk), junk);
    }
});
test("clientIp: two addresses in one /64 share a key; IPv4 and a missing header are unchanged", () => {
    const ip = (v) => clientIp(new Request("https://x/", { headers: v ? { "CF-Connecting-IP": v } : {} }));
    assert.equal(ip("2001:db8:1:2::a"), ip("2001:db8:1:2:ffff:ffff:ffff:ffff"));
    assert.notEqual(ip("2001:db8:1:2::a"), ip("2001:db8:1:3::a"));
    assert.equal(ip("203.0.113.9"), "203.0.113.9");
    assert.equal(ip(null), "local");
});
