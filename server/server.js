// Monsta online server. No packages needed: plain Node.js (version 18 or newer).
// Run locally with "node server.js", or deploy it (e.g. on Render as a Web Service: start command "node server.js").
const http=require('http'),crypto=require('crypto');
const PORT=process.env.PORT||8080;
const OWNER_HASH='37f7d89fc3152976c99be3028ebe01785ac98c0820e6eb0eb9dcd48e6da00a2c';   // sha256('monsta-owner:'+owner code); the code itself is never stored here
const MAX_PLAYERS=10,ROUND_SECS=180,HEAD_START=10;
const isOwner=k=>typeof k==='string'&&k.length<40&&crypto.createHash('sha256').update('monsta-owner:'+k.toUpperCase()).digest('hex')===OWNER_HASH;

/* ---------- a tiny WebSocket server (RFC 6455), so nothing has to be installed ---------- */
function wsAccept(req,sock){
  const key=req.headers['sec-websocket-key'];if(!key){sock.destroy();return null}
  const acc=crypto.createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+acc+'\r\n\r\n');
  sock.setNoDelay(true);
  const c={sock,buf:Buffer.alloc(0),frag:[],alive:true,onmsg:null,onclose:null,closed:false};
  c.send=s=>{if(c.closed)return;const p=Buffer.from(s);let h;
    if(p.length<126)h=Buffer.from([0x81,p.length]);else if(p.length<65536){h=Buffer.alloc(4);h[0]=0x81;h[1]=126;h.writeUInt16BE(p.length,2)}
    else{h=Buffer.alloc(10);h[0]=0x81;h[1]=127;h.writeBigUInt64BE(BigInt(p.length),2)}
    try{sock.write(Buffer.concat([h,p]))}catch(e){}};
  c.close=()=>{if(c.closed)return;c.closed=true;try{sock.end(Buffer.from([0x88,0]))}catch(e){}if(c.onclose)c.onclose()};
  sock.on('data',d=>{c.buf=Buffer.concat([c.buf,d]);
    while(c.buf.length>=2){const b0=c.buf[0],b1=c.buf[1],op=b0&15,fin=b0>>7,masked=b1>>7;let len=b1&127,o=2;
      if(len===126){if(c.buf.length<4)return;len=c.buf.readUInt16BE(2);o=4}else if(len===127){if(c.buf.length<10)return;len=Number(c.buf.readBigUInt64BE(2));o=10}
      if(len>1<<20){c.close();return}                              // nothing legitimate is that big
      const mo=o;if(masked)o+=4;if(c.buf.length<o+len)return;
      let p=c.buf.subarray(o,o+len);if(masked){const m=c.buf.subarray(mo,mo+4);p=Buffer.from(p);for(let i=0;i<p.length;i++)p[i]^=m[i&3]}
      c.buf=c.buf.subarray(o+len);
      if(op===8){c.close();return}
      if(op===9){try{sock.write(Buffer.concat([Buffer.from([0x8a,p.length]),p]))}catch(e){}continue}
      if(op===10){c.alive=true;continue}
      if(op===1||op===0){c.frag.push(p);if(fin){const s=Buffer.concat(c.frag).toString();c.frag=[];if(c.onmsg)c.onmsg(s)}}}});
  sock.on('close',()=>{c.closed=true;if(c.onclose)c.onclose()});sock.on('error',()=>{});
  return c}

/* ---------- lobbies ---------- */
const lobbies=new Map();      // code -> {code,pub,map,players:Map(id->player),round}
const bans=new Map();         // device id -> until (ms)
let nextId=1;
const code5=()=>{const a='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';let c='';for(let i=0;i<5;i++)c+=a[Math.floor(Math.random()*a.length)];return c};
const clean=(s,n)=>String(s||'').toUpperCase().replace(/[^A-Z0-9]/g,'').slice(0,n);
function lobbyOf(code,pub,map){let L=lobbies.get(code);if(!L){L={code,pub,map:map==='back'?'back':'lab',players:new Map(),round:null};lobbies.set(code,L)}return L}
function publicLobby(map){for(const L of lobbies.values())if(L.pub&&L.map===map&&L.players.size<MAX_PLAYERS&&!L.round)return L;let c;do c=code5();while(lobbies.has(c));return lobbyOf(c,true,map)}
function info(p){return {id:p.id,name:p.name,color:p.color,owner:p.owner,monster:p.monster||false,out:p.out||false}}
function bcast(L,msg,except){const s=JSON.stringify(msg);for(const p of L.players.values())if(p!==except)p.c.send(s)}
function sendTo(p,msg){p.c.send(JSON.stringify(msg))}
function leave(p){const L=p.lobby;if(!L)return;L.players.delete(p.id);p.lobby=null;bcast(L,{t:'leave',id:p.id,count:L.players.size});
  if(L.round){L.round.monsters=L.round.monsters.filter(i=>i!==p.id);checkRound(L)}
  if(!L.players.size)lobbies.delete(L.code)}
function join(p,L){leave(p);if(L.players.size>=MAX_PLAYERS){sendTo(p,{t:'full',code:L.code});L=publicLobby(L.map)}
  p.lobby=L;p.monster=false;p.out=false;L.players.set(p.id,p);
  sendTo(p,{t:'welcome',you:p.id,code:L.code,pub:L.pub,map:L.map,players:[...L.players.values()].filter(q=>q!==p).map(info),round:roundInfo(L)});
  bcast(L,{t:'join',p:info(p),count:L.players.size},p)}

/* ---------- Be the Monster rounds ---------- */
function roundInfo(L){const R=L.round;if(!R)return null;return {map:R.map,monsters:R.monsters,out:[...R.out],endsAt:R.endsAt,releaseAt:R.releaseAt,now:Date.now()}}
function startRound(L,map,by){if(L.round||L.players.size<2){sendTo(by,{t:'note',msg:L.round?'A round is already running.':'Be the Monster needs at least 2 players.'});return}
  const ids=[...L.players.keys()];for(let i=ids.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[ids[i],ids[j]]=[ids[j],ids[i]]}
  const n=ids.length>=6?2:1,now=Date.now();
  L.map=map==='back'?'back':'lab';
  L.round={map:L.map,monsters:ids.slice(0,n),out:new Set(),releaseAt:now+HEAD_START*1000,endsAt:now+(HEAD_START+ROUND_SECS)*1000};
  for(const p of L.players.values()){p.monster=L.round.monsters.includes(p.id);p.out=false;p.maimed=null}
  bcast(L,{t:'round',r:roundInfo(L)});
  L.round.timer=setTimeout(()=>endRound(L,'monkeys'),(HEAD_START+ROUND_SECS)*1000)}
function checkRound(L){const R=L.round;if(!R)return;
  if(!R.monsters.length){endRound(L,'monkeys');return}
  const monkeys=[...L.players.keys()].filter(i=>!R.monsters.includes(i));
  if(monkeys.length&&monkeys.every(i=>R.out.has(i)))endRound(L,'monsters')}
function endRound(L,winner){const R=L.round;if(!R)return;clearTimeout(R.timer);L.round=null;for(const p of L.players.values()){p.monster=false;p.out=false}
  bcast(L,{t:'roundEnd',winner})}

/* ---------- messages ---------- */
function onMessage(p,s){let m;try{m=JSON.parse(s)}catch(e){return}if(!m||typeof m.t!=='string')return;
  const L=p.lobby;
  switch(m.t){
    case 'hello':{p.dev=clean(m.dev,24)||('D'+p.id);p.name=clean(m.name,12)||'MONKEY';p.color=Array.isArray(m.color)?m.color.slice(0,3).map(v=>Math.max(0,Math.min(9,v|0))):[6,4,3];
      p.owner=isOwner(m.ownerKey);
      const until=bans.get(p.dev)||0;if(until>Date.now()){sendTo(p,{t:'banned',until});setTimeout(()=>p.c.close(),500);return}
      const code=clean(m.code,12),map=m.map==='back'?'back':'lab';join(p,code?lobbyOf(code,false,map):publicLobby(map));break}
    case 'join':{const code=clean(m.code,12),map=m.map==='back'?'back':'lab';join(p,code?lobbyOf(code,false,(lobbies.get(code)||{}).map||map):publicLobby(map));break}
    case 'peek':{const L2=lobbies.get(clean(m.code,12));sendTo(p,{t:'peek',code:clean(m.code,12),map:L2?L2.map:null,count:L2?L2.players.size:0});break}
    case 'owner':{p.owner=isOwner(m.key);if(L)bcast(L,{t:'me',p:info(p)},p);break}
    case 'map':{if(!L)return;if(L.players.size===1&&!L.round)L.map=m.map==='back'?'back':'lab';break}
    case 'me':{p.name=clean(m.name,12)||p.name;if(Array.isArray(m.color))p.color=m.color.slice(0,3).map(v=>Math.max(0,Math.min(9,v|0)));if(L)bcast(L,{t:'me',p:info(p)},p);break}
    case 's':{if(L)bcast(L,{t:'s',id:p.id,d:m.d},p);break}                                  // head + hands, ~15 times a second
    case 'ev':{if(!L||typeof m.k!=='string'||m.k.length>16)return;bcast(L,{t:'ev',id:p.id,k:m.k,d:m.d},p);break}   // soundboard, snowballs, punches...
    case 'rtc':{if(!L)return;const q=L.players.get(m.to);if(q)sendTo(q,{t:'rtc',from:p.id,d:m.d});break}   // voice chat setup between two players
    case 'kickAll':{if(!L||!p.owner)return;for(const q of [...L.players.values()])if(q!==p){sendTo(q,{t:'kicked'});join(q,publicLobby(L.map))}break}
    case 'ban':{if(!L||!p.owner)return;const q=L.players.get(m.id);if(!q||q===p)return;bans.set(q.dev,Date.now()+86400000);sendTo(q,{t:'banned',until:bans.get(q.dev)});leave(q);setTimeout(()=>q.c.close(),500);break}
    case 'startRound':{if(L)startRound(L,m.map,p);break}
    case 'catch':{if(!L||!L.round||!p.monster||Date.now()<L.round.releaseAt)return;const v=L.players.get(m.id);if(!v||v.monster||L.round.out.has(v.id))return;
      const how=typeof m.how==='string'&&/^(head|half|split|arm0|arm1)$/.test(m.how)?m.how:'half';
      if(how.startsWith('arm')){v.maimed=v.maimed||{};if(v.maimed[how])return;v.maimed[how]=1;bcast(L,{t:'maim',id:v.id,by:p.id,how});break}   // an arm torn off: they lose it but keep playing
      L.round.out.add(v.id);v.out=true;bcast(L,{t:'caught',id:v.id,by:p.id,how,d:m.d});checkRound(L);break}}}

const server=http.createServer((req,res)=>{
  res.setHeader('Access-Control-Allow-Origin','*');
  if(req.url==='/health'){res.end('ok');return}
  res.setHeader('Content-Type','text/plain');res.end('Monsta server is running. Lobbies: '+lobbies.size+', players: '+[...lobbies.values()].reduce((a,L)=>a+L.players.size,0))});
server.on('upgrade',(req,sock)=>{const c=wsAccept(req,sock);if(!c)return;
  const p={id:'p'+(nextId++),c,lobby:null,name:'MONKEY',color:[6,4,3],owner:false,dev:''};
  c.onmsg=s=>onMessage(p,s);c.onclose=()=>leave(p)});
setInterval(()=>{for(const L of lobbies.values())for(const p of L.players.values())try{p.c.sock.write(Buffer.from([0x89,0]))}catch(e){}},25000);   // keep connections alive through proxies
server.listen(PORT,()=>console.log('Monsta server listening on '+PORT));
