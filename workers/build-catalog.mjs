import fs from 'node:fs';
const root = new URL('../src/', import.meta.url);
const read = p => JSON.parse(fs.readFileSync(new URL(p, root), 'utf8'));
const reports = read('catalog/index.json'), database = read('catalog-db/index.json');
const reportSpecs = Object.fromEntries(reports.reports.map(r => [r.slug, read(`catalog/reports/${r.slug}.json`)]));
const endpointSpecs = Object.fromEntries(database.endpoints.map(e => [e.operationId, read(`catalog-db/endpoints/${e.operationId}.json`)]));
fs.writeFileSync(new URL('./catalog.json', import.meta.url), JSON.stringify({ reports, database, reportSpecs, endpointSpecs }));
console.log(JSON.stringify({ reports: reports.reports.length, endpoints: database.endpoints.length, reads: database.endpoints.filter(e=>e.method==='GET'&&!e.writeOperation).length }));
