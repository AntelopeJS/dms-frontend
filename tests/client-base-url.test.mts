import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clientAllowedHosts,
  configuredClientBaseUrl,
} from "../templates/vue/server/client-base-url.mjs";

function resolve(value: string | undefined) {
  const warnings: string[] = [];
  const hosts = clientAllowedHosts({ DMS_CLIENT_BASE_URL: value }, (message) =>
    warnings.push(message),
  );
  return { hosts, warnings };
}

void describe("the hosts the development server adds to Vite's allowedHosts", () => {
  void it("is the hostname of DMS_CLIENT_BASE_URL, without its port, for http and https (fails when the port or the scheme is kept)", () => {
    assert.deepEqual(resolve("https://dashboard.example.com").hosts, [
      "dashboard.example.com",
    ]);
    assert.deepEqual(resolve("https://dashboard.example.com:8443/").hosts, [
      "dashboard.example.com",
    ]);
    assert.deepEqual(resolve("http://dashboard.example.com:3001").hosts, [
      "dashboard.example.com",
    ]);
    assert.deepEqual(resolve("  http://Dashboard.Example.com  ").hosts, [
      "dashboard.example.com",
    ]);
  });

  void it("is nothing, without a warning, when DMS_CLIENT_BASE_URL is unset or blank (fails on a default of true)", () => {
    assert.deepEqual(resolve(undefined), { hosts: [], warnings: [] });
    assert.deepEqual(resolve("   "), { hosts: [], warnings: [] });
  });

  void it("is nothing and one warning that leaves the value out, on a value that is not an http(s) URL with a host (fails on a throw)", () => {
    for (const value of [
      "dashboard.example.com",
      "not a url",
      "file:///srv/dashboard",
      "ftp://user:hunter2@dashboard.example.com",
    ]) {
      const { hosts, warnings } = resolve(value);
      assert.deepEqual(hosts, [], value);
      assert.equal(warnings.length, 1, value);
      assert.match(
        warnings[0] ?? "",
        /DMS_CLIENT_BASE_URL is not an http\(s\) URL with a host/,
      );
      assert.doesNotMatch(warnings[0] ?? "", /hunter2/);
    }
  });
});

void describe("the configured public URL of the dashboard", () => {
  void it("is DMS_CLIENT_BASE_URL trimmed, and undefined when blank (fails when e-mails get a blank base URL)", () => {
    assert.equal(
      configuredClientBaseUrl({
        DMS_CLIENT_BASE_URL: " https://d.example.com ",
      }),
      "https://d.example.com",
    );
    assert.equal(
      configuredClientBaseUrl({ DMS_CLIENT_BASE_URL: "" }),
      undefined,
    );
    assert.equal(configuredClientBaseUrl({}), undefined);
  });
});
