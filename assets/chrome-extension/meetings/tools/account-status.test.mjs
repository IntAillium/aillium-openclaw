import { test } from 'node:test'
import assert from 'node:assert/strict'
import { connectionStatus } from '../account-status.js'
import { startRecording } from '../meetings-background.js'
const DEFAULT_API = 'https://api.aillium.cloud'
const conn = { paired: true, pairingCode: 'fixture', api: DEFAULT_API }
const sample = { user: { name: 'Demo user' }, organisation: 'Demo workspace', privacyMode: 'PRIVATE' }
const api = (opts={}) => ({ DEFAULT_API, connection: async () => conn,
  context: async ({redirect,signal}) => {assert.equal(redirect, 'error');assert.ok(signal);return sample}, ...opts })
test('a saved pairing requires a live identity check',async()=> {
  assert.deepEqual(await connectionStatus(api()),{label:'Connected to AilliumOS',user:'Demo user',workspace:'Demo workspace',privacy:'PRIVATE'})
})
test('unpaired and custom API do not make verification requests',async()=> {
  const context = () => { assert.fail('unexpected request') }
  assert.match((await connectionStatus(api({context,connection:async()=>({paired:false})}))).label,/Not paired/)
  assert.match((await connectionStatus(api({context,connection:async()=>({...conn,api:'https://other.invalid'})}))).label,/not verified/)
})
test('revoked, offline, missing identity, and concurrent account changes never show Connected',async()=> {
  const blocked = await connectionStatus(api({context:async()=>{throw Object.assign(Error(),{status:401})}}))
  assert.match(blocked.label,/revoked/)
  assert.equal(blocked.user,undefined)
  assert.match((await connectionStatus(api({context:async()=>{throw Error()}}))).label,/could not be reached/)
  assert.match((await connectionStatus(api({context:async()=>({})}))).label,/could not be verified/)
  let n=0
  assert.match((await connectionStatus(api({connection:async()=>n++ ? {...conn,pairingCode:'other fixture'} : conn}))).label,/changed/)
})
test('new tab and mic capture exit before touching the recorder',async()=> {
  for(const tab of [null,{id:1,url:'https://meet.google.com/example'},{id:2,url:'https://app.aillium.cloud/meetings'}]) {
    await assert.rejects(startRecording(tab),/Recording from Bridge is paused/)
  }
})
