import app from '../server/index.js';

export default function handler(req, res) {
  const requestUrl = new URL(req.url, 'http://vercel.local');
  const apiPath = requestUrl.searchParams.get('__api_path');
  if (apiPath !== null) {
    requestUrl.searchParams.delete('__api_path');
    const path = apiPath.split('/').filter(Boolean).map(segment => encodeURIComponent(decodeURIComponent(segment))).join('/');
    req.url = `/api/${path}${requestUrl.search}`;
  }
  return app(req, res);
}
