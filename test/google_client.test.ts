import { test } from "node:test";
import assert from "node:assert/strict";
import { googleClient } from "../src/lib/googleClient.js";
const json = '{"web":{"client_id":"123456-abc9.apps.googleusercontent.com","project_id":"p","auth_uri":"https://accounts.google.com/o/oauth2/auth","token_uri":"https://oauth2.googleapis.com/token","auth_provider_x509_cert_url":"https://www.googleapis.com/oauth2/v1/certs","client_secret":"GOCSPX-x","redirect_uris":["https://a"]}}';
test("full client JSON in GMAIL_CLIENT_ID", () => {
  process.env.GMAIL_CLIENT_ID = json; process.env.GMAIL_CLIENT_SECRET = "";
  assert.deepEqual(googleClient(), { id: "123456-abc9.apps.googleusercontent.com", secret: "GOCSPX-x" });
});
test("JSON split across both variables", () => {
  process.env.GMAIL_CLIENT_ID = json.slice(0, 200); process.env.GMAIL_CLIENT_SECRET = json.slice(200);
  assert.deepEqual(googleClient(), { id: "123456-abc9.apps.googleusercontent.com", secret: "GOCSPX-x" });
});
test("plain values with whitespace", () => {
  process.env.GMAIL_CLIENT_ID = " 123456-abc9.apps.googleusercontent.com\n"; process.env.GMAIL_CLIENT_SECRET = " GOCSPX-y ";
  assert.deepEqual(googleClient(), { id: "123456-abc9.apps.googleusercontent.com", secret: "GOCSPX-y" });
});
