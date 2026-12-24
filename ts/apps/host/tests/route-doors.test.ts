import { sha256Hex } from "@pe/host-core";
import { Context } from "effect";
import { expect, test } from "vite-plus/test";
import { PictureCaptureStore } from "../src/captures-route.ts";
import { rawHttp } from "./action-host.ts";
import { bootRooms } from "./rooms-house-world.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

test("The captures and schedules API doors keep answering beside the screens that share their paths", async () => {
  const host = await bootRooms({ plans: [] });
  try {
    const receipt = await Context.get(host.services, PictureCaptureStore).keep(png, {
      origin: "human",
      view: {},
      document: {},
      focus: null,
      registration: { imageSha256: sha256Hex(png) },
      marks: [],
    });
    const headers = { accept: "application/json" };
    for (const path of ["/captures", `/captures?before=${receipt.id}&after=${receipt.id}`]) {
      const listed = await rawHttp(host.baseUrl + path, { headers });
      expect(listed.headers["content-type"], listed.text).toContain("application/json");
      expect(JSON.parse(listed.text).captures).toMatchObject([{ id: receipt.id }]);
    }
    const picture = await fetch(host.baseUrl + receipt.url);
    expect(picture.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await picture.arrayBuffer())).toEqual(png);
    const reading = await rawHttp(`${host.baseUrl}/schedules/readings`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ key: "no.such.reading", input: {} }),
    });
    expect(reading.status, reading.text).toBe(409);
    expect(JSON.parse(reading.text).error.message).toBe("Unknown schedule read");
  } finally {
    await host.close();
  }
});
