import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { describe, expect, it } from "vitest";
import { HttpError } from "../src/lib/http.ts";
import { decodeCursor, encodeCursor } from "../src/lib/receipts.ts";

describe("search cursor", () => {
  const id = "0b6f8f5e-3c1a-4a59-9a59-7d1f3a2b9c10";

  it("round-trips", () => {
    expect(decodeCursor(encodeCursor("2026-10-25", id))).toEqual({ date: "2026-10-25", id });
  });

  it.each(["garbage", Buffer.from('{"d":"x","i":"y"}').toString("base64url"), ""])(
    "rejects %j with a 400",
    (cursor) => {
      expect(() => decodeCursor(cursor)).toThrow(HttpError);
    },
  );
});

describe("presigned upload URL", () => {
  // Same options as POST /uploads; checks that size and type are part of the signature.
  it("signs content-type and content-length", async () => {
    const s3 = new S3Client({
      region: "us-east-1",
      credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" },
    });
    const url = await getSignedUrl(
      s3,
      new PutObjectCommand({
        Bucket: "bucket",
        Key: "receipts/h/r/1.jpg",
        ContentType: "image/jpeg",
        ContentLength: 12345,
      }),
      { expiresIn: 900, signableHeaders: new Set(["content-type", "content-length"]) },
    );
    const signed = new URL(url).searchParams.get("X-Amz-SignedHeaders")?.split(";");
    expect(signed).toEqual(expect.arrayContaining(["content-length", "content-type", "host"]));
  });
});
