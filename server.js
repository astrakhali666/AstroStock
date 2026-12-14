import http from 'node:http';
import fs from 'node:fs';
import {randomBytes,randomInt,scryptSync,timingSafeEqual} from 'node:crypto';

const {FINNHUB_KEY:KEY,SMTP_HOST,SMTP_PORT=465,SMTP_USER,SMTP_PASS,PORT=3000,NODE_ENV,BREVO_KEY,MAIL_FROM}=process.env;
const DB='users.json';
const users=new Map(fs.existsSync(DB)?JSON.parse(fs.readFileSync(DB)):[]);
const save=()=>fs.writeFileSync(DB,JSON.stringify([...users]));
const sessions=new Map(),pending=new Map(),hits=new Map(),cache=new Map(),clients=new Set();
const mail=SMTP_HOST?(await import('nodemailer')).default.createTransport({host:SMTP_HOST,port:+SMTP_PORT,secure:+SMTP_PORT===465,auth:{user:SMTP_USER,pass:SMTP_PASS}}):null;

const hash=(p,salt)=>scryptSync(p,salt,32).toString('hex');
const matches=(p,u)=>timingSafeEqual(Buffer.from(hash(p,u.salt),'hex'),Buffer.from(u.hash,'hex'));
function limited(k,max){
  const now=Date.now(),a=(hits.get(k)||[]).filter(t=>now-t<600000);
  a.push(now);hits.set(k,a);return a.length>max;
}
async function sendCode(email,p){
  p.code=String(randomInt(100000,1000000));p.expires=Date.now()+600000;p.tries=0;
  const subject='Your AstroStock code',text=`Your code is ${p.code}. It expires in 10 minutes.`;
  if(BREVO_KEY){
    const r=await fetch('https://api.brevo.com/v3/smtp/email',{method:'POST',headers:{'api-key':BREVO_KEY,'content-type':'application/json'},body:JSON.stringify({sender:{email:MAIL_FROM,name:'AstroStock'},to:[{email}],subject,textContent:text})});
    if(!r.ok)throw Error(`Brevo ${r.status}: ${await r.text()}`);
  }else if(mail)await mail.sendMail({from:SMTP_USER,to:email,subject,text});
  else console.log(`Verification code for ${email}: ${p.code}`);
}

// Market data: one Finnhub connection shared by every visitor
const demo={};
const base=s=>demo[s]??=40+Math.random()*400;
async function finnhub(path,ttl){
  const c=cache.get(path);
  if(c&&Date.now()-c.at<ttl)return c.data;
  const r=await fetch('https://finnhub.io/api/v1/'+path,{headers:{'X-Finnhub-Token':KEY}});
  if(!r.ok)throw Error('Finnhub error '+r.status);
  const data=await r.json();cache.set(path,{at:Date.now(),data});return data;
}
async function info(s){
  if(!KEY){const p=base(s);return{demo:true,quote:{c:p,pc:p*.99,h:p*1.02,l:p*.98},name:s+' (demo)',metric:{'3MonthADReturnStd':35,beta:1.1,'52WeekHigh':p*1.3,'52WeekLow':p*.7},news:[]}}
  const day=d=>new Date(Date.now()-d*864e5).toISOString().slice(0,10);
  const [quote,profile,m,news]=await Promise.all([finnhub('quote?symbol='+s,30000),finnhub('stock/profile2?symbol='+s,36e5),finnhub(`stock/metric?symbol=${s}&metric=all`,36e5),finnhub(`company-news?symbol=${s}&from=${day(7)}&to=${day(0)}`,6e5)]);
  return{quote,name:profile.name||s,metric:m.metric||{},news:news.slice(0,5).map(n=>({title:n.headline,url:n.url}))};
}
const push=(s,p)=>{for(const c of clients)if(c.syms.includes(s))c.res.write(`data: ${JSON.stringify({s,p})}\n\n`)};
const wanted=()=>new Set([...clients].flatMap(c=>c.syms));
let ws;const subbed=new Set();
function sync(){
  if(ws?.readyState!==1)return;
  const w=wanted();
  for(const s of w)if(!subbed.has(s)&&subbed.size<50){ws.send(JSON.stringify({type:'subscribe',symbol:s}));subbed.add(s)}
  for(const s of subbed)if(!w.has(s)){ws.send(JSON.stringify({type:'unsubscribe',symbol:s}));subbed.delete(s)}
}
function connect(){
  ws=new WebSocket('wss://ws.finnhub.io?token='+KEY);
  ws.onopen=()=>{subbed.clear();sync()};
  ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.type==='trade'){const last={};for(const t of m.data)last[t.s]=t.p;for(const s in last)push(s,last[s])}};
  ws.onclose=()=>setTimeout(connect,5000);
}
if(KEY)connect();else setInterval(()=>{for(const s of wanted()){demo[s]=base(s)*(1+(Math.random()-.5)*.003);push(s,demo[s])}},1000);

http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://x');
  const send=(code,data,headers={})=>{res.writeHead(code,{'Content-Type':'application/json',...headers});res.end(JSON.stringify(data))};
  try{
    if(req.method==='GET'&&url.pathname==='/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(fs.readFileSync('public/index.html'))}
    let body={};
    if(req.method==='POST'){
      if(req.headers['content-type']!=='application/json')return send(415,{error:'JSON only'});
      let raw='';for await(const c of req){raw+=c;if(raw.length>5000)return send(413,{error:'Too large'})}
      body=JSON.parse(raw);
    }
    const sid=/sid=([a-f0-9]+)/.exec(req.headers.cookie||'')?.[1];
    const me=sessions.get(sid),email=String(body.email||'').trim().toLowerCase(),pass=String(body.password||'');
    const login=e=>{const id=randomBytes(24).toString('hex');sessions.set(id,e);send(200,{email:e,symbols:users.get(e).symbols},{'Set-Cookie':`sid=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400${NODE_ENV==='production'?'; Secure':''}`})};
    const route=req.method+' '+url.pathname;
    if(route.startsWith('POST /api/')&&['signup','login','verify'].some(x=>route.endsWith(x))&&(limited((NODE_ENV==='production'&&req.headers['x-forwarded-for']?.split(',')[0])||req.socket.remoteAddress,30)||limited('try:'+email,10)))return send(429,{error:'Too many tries. Wait 10 minutes.'});
    if(route==='POST /api/signup'){
      if(!/^\S+@\S+\.\S+$/.test(email)||pass.length<8)return send(400,{error:'Enter a real email and a password of 8+ characters.'});
      if(users.has(email))return send(409,{error:'That email already has an account.'});
      if(limited('mail:'+email,3))return send(429,{error:'Too many codes. Wait 10 minutes.'});
      const salt=randomBytes(16).toString('hex'),p={salt,hash:hash(pass,salt)};
      await sendCode(email,p);pending.set(email,p);return send(200,{ok:true});
    }
    if(route==='POST /api/verify'){
      const p=pending.get(email);
      if(!p||Date.now()>p.expires||++p.tries>5)return send(400,{error:'Code expired. Sign up again for a new one.'});
      if(p.code!==String(body.code).trim()||!matches(pass,p))return send(400,{error:'Wrong code.'});
      users.set(email,{salt:p.salt,hash:p.hash,symbols:['AAPL','MSFT','NVDA','TSLA']});pending.delete(email);save();return login(email);
    }
    if(route==='POST /api/login'){
      const u=users.get(email);
      return u&&matches(pass,u)?login(email):send(401,{error:'Wrong email or password.'});
    }
    if(!me)return send(401,{error:'Log in first.'});
    if(route==='GET /api/me')return send(200,{email:me,symbols:users.get(me).symbols});
    if(route==='POST /api/logout'){sessions.delete(sid);return send(200,{})}
    if(route==='POST /api/symbols'){
      const list=[...new Set((body.symbols||[]).filter(s=>/^[A-Z][A-Z.]{0,6}$/.test(s)))].slice(0,20);
      users.get(me).symbols=list;save();return send(200,{symbols:list});
    }
    if(route==='GET /api/stock'){
      const s=url.searchParams.get('s')||'';
      if(!/^[A-Z][A-Z.]{0,6}$/.test(s))return send(400,{error:'Bad ticker'});
      return send(200,await info(s));
    }
    if(route==='GET /api/stream'){
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});res.write(':ok\n\n');
      const c={res,syms:users.get(me).symbols};clients.add(c);sync();
      req.on('close',()=>{clients.delete(c);sync()});return;
    }
    send(404,{error:'Not found'});
  }catch(e){console.error(e.message);send(500,{error:'Something went wrong on the server.'})}
}).listen(PORT,()=>console.log(`AstroStock on http://localhost:${PORT} | email: ${BREVO_KEY?'Brevo':mail?'SMTP':'OFF (codes print here)'}`));
