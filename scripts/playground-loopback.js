const { Server } = require('node:net');

// Playground CLI has no bind-address option. Restrict its listeners in the
// child process while it offers automatic admin login.
const listen = Server.prototype.listen;
Server.prototype.listen = function (target, ...args) {
	if (typeof target === 'number') {
		if (typeof args[0] === 'string') {
			args.shift();
		}
		return listen.call(this, target, '127.0.0.1', ...args);
	}
	if (target && typeof target === 'object' && target.port !== undefined) {
		return listen.call(this, { ...target, host: '127.0.0.1' }, ...args);
	}
	return listen.call(this, target, ...args);
};
