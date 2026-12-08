'use strict';
// BC-SEC-NPM-REM02: re2 is deliberately not installed (see package.json). superstatic catches this
// error and falls back to JavaScript RegExp. Nothing else in this project loads re2.
throw Object.assign(new Error('re2 is not installed in this project (BC-SEC-NPM-REM02)'), { code: 'MODULE_NOT_FOUND' });
