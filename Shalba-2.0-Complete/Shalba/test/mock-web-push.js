'use strict';

const fs = require('node:fs');
const Module = require('node:module');

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request !== 'web-push') return originalLoad.call(this, request, parent, isMain);
  return {
    setVapidDetails() {},
    async sendNotification(subscription, payload) {
      fs.appendFileSync(process.env.SHALBA_TEST_PUSH_FILE,
        `${JSON.stringify({ subscription, payload: JSON.parse(payload) })}\n`);
    },
  };
};
