import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequest } from '../functions/_middleware.js';

const createContext = (requestUrl) => {
  let nextCalls = 0;

  return {
    request: new Request(requestUrl),
    next: async () => {
      nextCalls += 1;
      return new Response('served by Pages');
    },
    get nextCalls() {
      return nextCalls;
    },
  };
};

test('legacy hostname redirects to the new hostname with a permanent status', async () => {
  const context = createContext('https://kachploy.pages.dev/');

  const response = await onRequest(context);

  assert.equal(response.status, 301);
  assert.equal(response.headers.get('location'), 'https://kachploy.vercel.app/');
  assert.equal(context.nextCalls, 0);
});

test('legacy hostname preserves the original path', async () => {
  for (const path of ['/about', '/how-it-works', '/dashboard']) {
    const context = createContext(`https://kachploy.pages.dev${path}`);
    const response = await onRequest(context);

    assert.equal(response.status, 301);
    assert.equal(response.headers.get('location'), `https://kachploy.vercel.app${path}`);
    assert.equal(context.nextCalls, 0);
  }
});

test('legacy hostname preserves the query string', async () => {
  const context = createContext('https://kachploy.pages.dev/how-it-works?ref=google&utm=campaign');
  const response = await onRequest(context);

  assert.equal(response.status, 301);
  assert.equal(
    response.headers.get('location'),
    'https://kachploy.vercel.app/how-it-works?ref=google&utm=campaign',
  );
  assert.equal(context.nextCalls, 0);
});

test('other hosts and preview deployments continue to be served without a redirect', async () => {
  for (const requestUrl of [
    'https://kachploy.vercel.app/about',
    'https://abc123-kachploy.pages.dev/about',
    'https://example.com/about',
  ]) {
    const context = createContext(requestUrl);
    const response = await onRequest(context);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('location'), null);
    assert.equal(context.nextCalls, 1);
  }
});
