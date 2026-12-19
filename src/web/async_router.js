// An express Router whose async handlers can't leave a request hanging:
// a rejected promise is passed to onError(res, err) instead of being lost
// (Express 4 does not catch async errors by itself).
import express from 'express';

export function asyncRouter(onError) {
  const router = express.Router();
  for (const method of ['get', 'post', 'put', 'delete']) {
    const original = router[method].bind(router);
    router[method] = (path, ...handlers) =>
      original(path, ...handlers.map((fn) => (req, res, next) =>
        Promise.resolve(fn(req, res, next)).catch((e) => onError(res, e))));
  }
  return router;
}
