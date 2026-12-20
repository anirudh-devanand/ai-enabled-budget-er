import { expect, test } from "@playwright/test";
import { balanceGroups, MemoryTokenStorage, WoneyClient } from "../packages/api-client/src";

test("sum exact cents, signed debt and separate currencies, excluding hidden and import-only rows", () => {
  expect(balanceGroups([
    {balance:"0.1", currency:"CAD"}, {balance:"0.2", currency:"CAD"},
    {balance:"-0.31", currency:"CAD"}, {balance:"0", currency:"USD"},
    {balance:"2000000000", currency:"USD", hidden:true},
    {balance:null, currency:"USD", provider:"csv"},
    {balance:"15", currency:"EUR"}, {balance:null, currency:"EUR"},
    {balance:"100", currency:"EUR"}, {balance:"40", currency:"XXX"},
  ])).toEqual([
    {currency:"CAD", amount:"-0.01"}, {currency:"USD", amount:"0.00"},
    {currency:"EUR", amount:null}, {currency:"XXX", amount:null},
  ]);
});

const original = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = original; });

test("concurrent reads share one rotation and resume once", async () => {
  const client = new WoneyClient("http://127.0.0.1", new MemoryTokenStorage(), {cookieSession:true});
  let attempts = 0;
  let rotations = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/refresh")) {
      rotations++;
      await new Promise(resolve => setTimeout(resolve, 10));
      return Response.json({access_token:"fixture"});
    }
    attempts++;
    return new Headers(init?.headers).has("authorization")
      ? Response.json({id:"example"}) : Response.json({}, {status:401});
  };
  const results = await Promise.all([client.me(), client.me(), client.me()]);
  expect([attempts, rotations]).toEqual([6, 1]);
  expect(results.map(r => r.id)).toEqual(["example", "example", "example"]);
});

test("a refresh completing after sign out cannot restore the profile", async () => {
  const storage = new MemoryTokenStorage();
  const client = new WoneyClient("http://127.0.0.1", storage, {cookieSession:true});
  let signal!: () => void;
  const pending = new Promise<void>(resolve => { signal = resolve; });
  let resume!: () => void;
  const done = new Promise<void>(resolve => { resume = resolve; });
  globalThis.fetch = async url => {
    if (String(url).endsWith("/refresh")) {
      signal();
      await done;
      return Response.json({access_token:"fixture"});
    }
    if (String(url).endsWith("/logout")) return new Response(null, {status:204});
    return Response.json({}, {status:401});
  };
  const reading = client.me();
  await pending;
  await client.logout();
  resume();
  await expect(reading).rejects.toMatchObject({status:401});
  expect(storage.getAccessToken()).toBeNull();
});

test("a network timeout stops a pending request and does not resubmit a write", async () => {
  const client = new WoneyClient("http://127.0.0.1", undefined, {timeoutMs:10});
  let requests = 0;
  globalThis.fetch = (_, options) => new Promise((_, reject) => {
    requests++;
    options!.signal!.addEventListener("abort", () => reject(new Error("timeout")));
  });
  await expect(client.me()).rejects.toMatchObject({status:408, detail:"Read timed out"});
  await expect(client.correctTransaction("sample", "food")).rejects.toMatchObject({status:408, detail:"Outcome unknown"});
  expect(requests).toBe(2);
});
