function wrapHandler(handler) {
  if (typeof handler !== 'function' || handler.length === 4) return handler;
  return function wrapped(req, res, next) {
    try {
      const result = handler(req, res, next);
      if (result && typeof result.then === 'function') result.catch(next);
    } catch (error) {
      next(error);
    }
  };
}

/** Express 4 不会自行捕获 async 路由异常；这里统一转交给 next(error)。 */
function asyncRoutes(app) {
  const wrapped = {};
  for (const method of ['get', 'post', 'put', 'delete', 'patch', 'use']) {
    wrapped[method] = (...args) => app[method](...args.map(wrapHandler));
  }
  return wrapped;
}

module.exports = { asyncRoutes };
