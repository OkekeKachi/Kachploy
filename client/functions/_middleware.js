const LEGACY_HOST = 'kachploy.pages.dev';
const NEW_ORIGIN = 'https://kachploy.vercel.app';

export async function onRequest(context) {
  const url = new URL(context.request.url);

  if (url.hostname !== LEGACY_HOST) {
    return context.next();
  }

  const target = new URL(NEW_ORIGIN);
  target.pathname = url.pathname;
  target.search = url.search;

  return Response.redirect(target.toString(), 301);
}
