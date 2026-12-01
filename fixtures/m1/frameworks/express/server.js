const express = require('express');
const app = express();
app.get('/', (_q, s) => s.send('<h1>Hello express</h1>'));
app.listen(Number(process.env.PORT) || 3000, '127.0.0.1');
