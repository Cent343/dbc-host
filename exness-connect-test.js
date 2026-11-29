// Offline test of POST /api/broker/connect (provider exness) and the poll loop, with a mocked Exness and a mocked database: `node exness-connect-test.js`
const assert=require('assert'),crypto=require('crypto');
process.env.BROKER_SECRET=crypto.randomBytes(32).toString('hex');
const B=require('./brokers.js'),XT=require('./exness-trader.js');
const {privateKey}=crypto.generateKeyPairSync('ed25519'); const pem=privateKey.export({type:'pkcs8',format:'pem'});
const stored=[],saved=[];
global.fetch=async(url)=>{const p=new URL(url).pathname;const j=b=>({ok:true,status:200,json:async()=>b});
 if(p.endsWith('/account'))return j({account_id:'12345678',settings:{currency:'USD'}});
 if(p.endsWith('/limits'))return j({limits:{rest:{methods:[]},websocket:{}}});
 if(p.endsWith('/snapshot'))return j({positions:[],orders:[],account_state:{balance:'500.00',equity:'500.00',used_margin:'0'}});
 return j({items:[],has_more:false});};
const dbFetch=async(path,opts)=>{saved.push({path,body:opts&&opts.body});return {ok:true,json:async()=>[]}};
const mk=(url,body)=>{const req=new (require('events'))();req.url=url;req.method='POST';req.headers={'x-dabanks-key':'a'.repeat(32)};setImmediate(()=>{req.emit('data',JSON.stringify(body));req.emit('end')});return req};
const run=async body=>{let out;const send=(c,o)=>out={c,o};
 await B.handle(mk('/api/broker/connect',body),{},{send,owner:async()=>({uid:'u1'}),keyOk:()=>true,dbFetch,H:{},store:async(u,p)=>stored.push({u,p})});return out};
(async()=>{
 let r=await run({provider:'exness',api_key:'exnsk-live-abc123',private_key:pem,account_id:'12345678'});
 assert.strictEqual(r.c,200,JSON.stringify(r)); assert.strictEqual(r.o.balance,'500.00');
 assert.strictEqual(stored[0].p.platform,'EXNESS'); assert(!('_skipped' in stored[0].p));
 const link=JSON.parse(saved.find(s=>/broker_links/.test(s.path)).body);
 assert.strictEqual(link.provider,'exness'); assert(!/BEGIN|exnsk/.test(link.token_enc),'stored credentials must be encrypted');
 console.log('ok connect: 200, stored as EXNESS, credentials encrypted in the DB row');
 r=await run({provider:'exness',api_key:'exnsk-live-abc123',private_key:'junk',account_id:'12345678'}); assert.strictEqual(r.c,400); console.log('ok bad private key ->',r.o.reason);
 r=await run({provider:'exness',api_key:'x',private_key:pem,account_id:'12345678'}); assert.strictEqual(r.c,400);
 r=await run({provider:'exness',api_key:'exnsk-live-abc123',private_key:pem,account_id:'abc'}); assert.strictEqual(r.c,400); console.log('ok bad key id / account number refused');
 // tick: decrypts and polls an exness link, throttled by last_ok
 const patched=[];stored.length=0;
 const enc=JSON.parse(saved.find(s=>/broker_links/.test(s.path)).body).token_enc;
 const BK=B.create({dbFetch:async(path,opts)=>{ if(/select=id,user_id/.test(path))return{ok:true,json:async()=>[{id:1,user_id:'u1',provider:'exness',env:'live',account_id:'12345678',token_enc:enc,last_ok:null},{id:2,user_id:'u1',provider:'exness',env:'live',account_id:'87654321',token_enc:enc,last_ok:new Date().toISOString()}]}; if(opts&&opts.method==='PATCH')patched.push(JSON.parse(opts.body)); return{ok:true,json:async()=>[]}},H:{},store:async(u,p)=>stored.push(p)});
 await BK.tick(); assert.strictEqual(stored.length,1); assert.strictEqual(patched[0].last_error,null); console.log('ok tick: polled the due Exness link, skipped the one polled <60s ago');
})().catch(e=>{console.error('FAIL',e);process.exit(1)});
