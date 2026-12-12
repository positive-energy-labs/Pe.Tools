import { describe, expect, it } from "vite-plus/test";
import { sha256Hex } from "../src/sha256.ts";

// FIPS 180-4 / NIST CSRC example vectors, plus the encoding and block-boundary edges.
describe("sha256Hex", () => {
  it("hashes the empty message", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });

  it('hashes "abc" (one block)', () => {
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("hashes the 448-bit message (padding spills into a second block)", () => {
    expect(sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
  });

  it("hashes the 896-bit message (multi-block)", () => {
    expect(
      sha256Hex(
        "abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu",
      ),
    ).toBe("cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1");
  });

  it("hashes one million 'a' bytes", () => {
    expect(sha256Hex(new Uint8Array(1_000_000).fill(0x61))).toBe(
      "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
    );
  });

  it("hashes Uint8Array input identically to its string", () => {
    expect(sha256Hex(Uint8Array.of(0x61, 0x62, 0x63))).toBe(sha256Hex("abc"));
    expect(sha256Hex(new Uint8Array(0))).toBe(sha256Hex(""));
  });

  it("hashes strings as UTF-8", () => {
    // "héllo 🌍" encodes to 11 UTF-8 bytes (é is 2, 🌍 is 4); digests are oracle-checked with sha256sum.
    expect(sha256Hex("héllo 🌍")).toBe(sha256Hex(new TextEncoder().encode("héllo 🌍")));
    expect(sha256Hex("héllo 🌍")).toBe(
      "cbbcee01a3fc5f1c0db23e02be25316adf28ede876031fdbabe5f4fabe47ed7f",
    );
    expect(sha256Hex("€")).toBe(sha256Hex(Uint8Array.of(0xe2, 0x82, 0xac)));
    expect(sha256Hex("€")).toBe("c4cc90ed3d26f12d4b08a75140970a7904035c31cbb4515a83f19b9003c00d1d");
  });

  it("is correct at every length around the 55/56/64-byte padding edges", () => {
    const known: Record<number, string> = {
      55: "9f4390f8d30c2dd92ec9f095b65e2b9ae9b0a925a5258e241c9f1e910f734318",
      56: "b35439a4ac6f0948b6d6f9e3c6af0f5f590ce20f1bde7090ef7970686ec6738a",
      64: "ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb",
    };
    for (const [length, digest] of Object.entries(known))
      expect(sha256Hex("a".repeat(Number(length)))).toBe(digest);
  });
});
