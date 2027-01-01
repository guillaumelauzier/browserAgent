import { controlUrls, startQaSites } from './server.mjs';

const { origin, close } = await startQaSites(43731, { controlOnly: true });

for (const url of controlUrls(origin)) console.log(url);
process.on('SIGINT', async () => { await close(); });
process.on('SIGTERM', async () => { await close(); });
