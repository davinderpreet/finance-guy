import { test } from "node:test";
import assert from "node:assert/strict";
import { googleClient } from "../src/lib/googleClient.js";
test("accepts downloaded client JSON in GMAIL_CLIENT_ID", () => {
  process.env.GMAIL_CLIENT_ID = ' {"web":{"client_id":"123-abc.apps.googleusercontent.com","client_secret":"GOCSPX-x"}} ';
  process.env.GMAIL_CLIENT_SECRET = "something-else";
  assert.deepEqual(googleClient(), { id: "123-abc.apps.googleusercontent.com", secret: "GOCSPX-x" });
});
test("plain values with whitespace", () => {
  process.env.GMAIL_CLIENT_ID = " 123-abc.apps.googleusercontent.com\n";
  process.env.GMAIL_CLIENT_SECRET = " GOCSPX-y ";
  assert.deepEqual(googleClient(), { id: "123-abc.apps.googleusercontent.com", secret: "GOCSPX-y" });
});
