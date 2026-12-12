'use strict';
const { handle } = require('../lib/handler'); const { corsHeaders } = require('../lib/cors');
module.exports = async (req, res) => {
  Object.entries(corsHeaders(process.env)).forEach(([k, v]) => res.setHeader(k, v)); res.setHeader('Cache-Control', 'no-store');
  const out = await handle({ method: req.method, body: req.body, headers: req.headers, route: 'agent' }, process.env);
  if (out.body === null) return res.status(out.status).end(); return res.status(out.status).json(out.body);
};
