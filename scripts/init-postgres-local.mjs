import { readFileSync } from 'node:fs'
import pg from 'pg'

const password = name => readFileSync(name + '.local', 'utf8').trim()
const client = new pg.Client({
  host: '127.0.0.1', port: 56549, user: 'postgres', database: 'postgres', password: password('admin'),
})
try {
  await client.connect()
  const target = await client.query(`SELECT 1 WHERE inet_server_port()=56549
    AND host(inet_server_addr())='127.0.0.1' AND current_setting('server_version_num')::int / 10000=17`)
  const secret = password('runner')
  if (!target.rowCount || !/^[0-9a-f]{64}$/.test(secret)) throw new Error('Invalid setup')
  await client.query(`CREATE ROLE workbench_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${secret}'`)
  await client.query('CREATE DATABASE leader_workbench OWNER workbench_app')
  await client.query('REVOKE ALL ON DATABASE leader_workbench FROM PUBLIC')
} catch {
  console.error('Could not provision the isolated workbench database.')
  process.exitCode = 1
} finally {
  await client.end()
}
