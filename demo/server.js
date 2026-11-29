import http from 'node:http';

const port = Number(process.env.PORT || 3000);

http.createServer((req, res) => {
  if (req.url === '/hi') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('ok-200');
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found');
}).listen(port, () => {
  console.log(`demo local server on http://127.0.0.1:${port}  (GET /hi -> ok-200)`);
});
