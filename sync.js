/* Cyber Mustangs Scouting — Supabase sync.
   Design notes:
   - Local storage is the source of truth. Nothing here can lose a scout's work.
   - Every write goes into an outbox; a flusher drains it whenever it can.
     There is no "if online" branch, because navigator.onLine lies (captive
     portals at venues report online while every request dies).
   - Each device writes only its OWN row per team, so scouts never overwrite
     each other. The receiver merges all device rows.
   - Reads are polled, not websockets: fewer moving parts, survives flaky wifi,
     and recovers from a dropped connection with no reconnect logic.        */
(function(){
/* Defaults for Team 24052's project. A publishable key is designed to live in
   client code; swap or clear these two lines to point the app elsewhere.      */
const DEF_URL='https://brhljdkuynvwrkcmgdvl.supabase.co';
const DEF_KEY='sb_publishable_prEESBIBzKDxyPtfzJJbCA_V2A7yTD_';
const CFG='cms_sync_cfg', OUT='cms_sync_outbox', SEEN='cms_sync_pushed', CUR='cms_sync_cursor';
const PUSH_MS=4000, POLL_MS=4000, QUIET_MS=2500;  // wait for typing to stop before pushing

const ls=(k,d)=>{try{return JSON.parse(localStorage.getItem(k))??d}catch(e){return d}};
const put=(k,v)=>localStorage.setItem(k,JSON.stringify(v));
const uuid=()=>(crypto.randomUUID?crypto.randomUUID():'d'+Math.random().toString(36).slice(2)+Date.now());

const S={
  cfg: ls(CFG,{url:DEF_URL,key:DEF_KEY,event:'',scout:'',mode:'scout',on:false}),
  out: ls(OUT,[]),
  pushed: ls(SEEN,{}),
  cursor: ls(CUR,''),
  mute:false, state:'off', lastErr:'', lastOk:0, pulled:0,

  init(){
    if(!this.cfg.device){this.cfg.device=uuid();this.saveCfg()}
    if(!this.cfg.url)this.cfg.url=DEF_URL;
    if(!this.cfg.key)this.cfg.key=DEF_KEY;
    if(this.cfg.receiver!==undefined){this.cfg.mode=this.cfg.receiver?'pit':'scout';delete this.cfg.receiver;this.saveCfg()}
    setInterval(()=>{this.scan();this.flush()},PUSH_MS);   // also catches work left unsent at last launch
    setInterval(()=>this.pull(),POLL_MS);
    addEventListener('online',()=>{this.scan();this.flush();this.pull()});
    document.addEventListener('visibilitychange',()=>{if(!document.hidden){this.scan();this.flush();this.pull()}});
    this.paint();
  },
  saveCfg(){put(CFG,this.cfg);this.paint()},
  // the pit owns everything: drop read-only locks and re-read the whole event,
  // because locked rows are placeholders that carry no scouting data
  becomePit(){
    (DB.teams||[]).forEach(t=>{if(t.own===false)t.own=true});
    this.cursor=''; put(CUR,'');
    this.mute=true; save(); this.mute=false;
    this.pull();
  },
  head(extra){const k=this.cfg.key, h={apikey:k};
    if(/^eyJ/.test(k))h.Authorization='Bearer '+k;      // legacy anon key only
    return Object.assign(h,extra||{})},
  ready(){return this.cfg.on&&this.cfg.url&&this.cfg.key&&this.cfg.event},
  why(){                      // what is still missing, in plain words
    if(!this.cfg.url)return 'no project URL';
    if(!this.cfg.key)return 'no API key';
    if(!this.cfg.event)return 'no event code';
    if(!this.cfg.on)return 'not switched on';
    return '';
  },
  base(){return String(this.cfg.url||'').trim().replace(/\/+$/,'').replace(/\/rest\/v1$/,'')},

  /* ---------- outbox ---------- */
  // called after every local save(); finds teams whose upd moved on
  scan(){
    if(this.mute||!this.ready())return;
    const now=Date.now(); let q=false, later=false;
    (DB.teams||[]).forEach(t=>{
      const num=(t.num||'').trim();
      if(t.own===false)return;                                  // another scout's team: read-only here
      if(!num){if(t.sn)later=true;return}                       // number cleared: deal with it once settled
      if(this.pushed[num]===t.upd)return;
      if(now-(t.upd||0)<QUIET_MS){later=true;return}            // still typing: 12 / 123 / 1234 are not teams
      if(t.sn&&t.sn!==num){this.void(t.sn);delete this.pushed[t.sn]}  // retract the half-typed number
      t.sn=num;
      this.enqueue(num,t); q=true;
    });
    if(later){clearTimeout(this._re);this._re=setTimeout(()=>{this.scan();this.flush()},QUIET_MS+150)}
    if(q)this.paint();
  },
  // tell the pit this device no longer claims that team number
  void(num){
    this.out=this.out.filter(r=>r.team_num!==num);
    this.out.push({event:this.cfg.event,team_num:num,device_id:this.cfg.device,
                   scout:this.cfg.scout||null,data:{_void:true},updated_at:new Date().toISOString(),_upd:-1});
    put(OUT,this.out);
  },
  enqueue(num,t){
    this.out=this.out.filter(r=>r.team_num!==num);             // snapshots are idempotent: keep newest only
    this.out.push({event:this.cfg.event,team_num:num,device_id:this.cfg.device,
                   scout:this.cfg.scout||null,data:t,updated_at:new Date().toISOString(),_upd:t.upd});
    put(OUT,this.out);
  },

  async flush(){
    if(!this.ready()||!this.out.length||this._busy)return;
    this._busy=true;
    try{
      while(this.out.length){
        const row=this.out[0], {_upd,...body}=row;
        const r=await fetch(this.base()+'/rest/v1/scout_snapshots?on_conflict=event,team_num,device_id',{
          method:'POST',
          headers:this.head({'Content-Type':'application/json',Prefer:'resolution=merge-duplicates,return=minimal'}),
          body:JSON.stringify(body)});
        if(!r.ok){this.state='error';this.lastErr='HTTP '+r.status+' '+(await r.text()).slice(0,120);break}
        this.out.shift(); put(OUT,this.out);
        this.pushed[row.team_num]=_upd; put(SEEN,this.pushed);
        this.state='ok'; this.lastOk=Date.now(); this.lastErr='';
      }
    }catch(e){this.state='offline';this.lastErr=String(e.message||e)}
    this._busy=false; this.paint();
  },

  /* ---------- receiver ---------- */
  async pull(){
    if(!this.ready()||this._pulling)return;
    this._pulling=true;
    try{
      const since=this.cursor||'1970-01-01T00:00:00Z';
      const u=this.base()+'/rest/v1/scout_snapshots'
        +'?select=team_num,device_id,scout,data,updated_at'
        +'&event=eq.'+encodeURIComponent(this.cfg.event)
        +'&updated_at=gt.'+encodeURIComponent(since)
        +'&order=updated_at.asc&limit=500';
      const r=await fetch(u,{headers:this.head()});
      if(!r.ok){this.state='error';this.lastErr='HTTP '+r.status;}
      else{
        const rows=await r.json();
        this.state='ok'; this.lastOk=Date.now(); this.lastErr='';
        const mine=this.cfg.device;
        const fresh=rows.filter(x=>x.device_id!==mine);        // don't re-apply our own writes
        if(fresh.length){this.apply(fresh);this.pulled+=fresh.length}
        if(rows.length){this.cursor=rows[rows.length-1].updated_at;put(CUR,this.cursor)}
      }
    }catch(e){this.state='offline';this.lastErr=String(e.message||e)}
    this._pulling=false; this.paint();
  },

  // merge remote device snapshots into the local picture
  apply(rows){
    this.mute=true;
    const sig=o=>JSON.stringify(o);
    DB.remote=DB.remote||{}; DB.killed=DB.killed||{}; DB.resolved=DB.resolved||{};
    const pit=this.cfg.mode==='pit';
    DB.gone=DB.gone||{};
    rows.forEach(row=>{
      const inc=row.data||{}, num=row.team_num, dev=row.device_id;
      if(inc&&inc._void){                       // a device retracted this team number
        if(DB.remote&&DB.remote[num])delete DB.remote[num][dev];
        const others=DB.remote&&DB.remote[num]&&Object.keys(DB.remote[num]).length;
        const lt=DB.teams.find(x=>(x.num||'').trim()===num);
        if(lt&&!others&&(lt.own===false||!(lt.notes||[]).length&&!(lt.autos||[]).length&&!(lt.matches||[]).length)){
          DB.teams=DB.teams.filter(x=>x!==lt); DB.gone[num]=Date.parse(row.updated_at)||Date.now();
        }
        return;
      }
      const tomb=DB.gone[num];
      if(tomb&&(Date.parse(row.updated_at)||0)<=tomb)return;   // deleted here; this row predates that
      if(tomb)delete DB.gone[num];                             // genuinely new scouting: let it back
      let t=DB.teams.find(x=>(x.num||'').trim()===num);
      if(!pit){                                   // scout device: look, don't merge
        if(t&&t.own!==false)return;               // my own team: leave my entries alone
        if(!t){t={id:'lk'+num+'_'+Date.now(),num:num,name:'',caps:{},rates:{},
                  autos:[],notes:[],matches:[],own:false,upd:0};DB.teams.push(t)}
        t.own=false; t.name=inc.name||t.name; t.from=row.scout||t.from; t.gotAt=Date.now();
        return;
      }
      if(!t){t={id:'r'+num+'_'+Date.now(),num:num,name:'',drive:'',rw:'',rl:'',robot:'',
               caps:{},rates:{},autos:[],notes:[],matches:[],star:false,dnp:false,upd:0,base:{}};
             DB.teams.push(t)}
      t.base=t.base||{};
      const kill=DB.killed[num]||[];
      // lists: union, minus anything deleted here in the pit
      (inc.notes||[]).forEach(n=>{const k='n'+n.at+n.txt; if(kill.includes(k))return;
        if(!(t.notes||[]).some(o=>o.at===n.at&&o.txt===n.txt))(t.notes=t.notes||[]).push(n)});
      (inc.autos||[]).forEach(a=>{const k='a'+sig(a); if(kill.includes(k))return;
        if(!(t.autos||[]).some(o=>sig(o)===sig(a)))(t.autos=t.autos||[]).push(a)});
      (inc.matches||[]).forEach(m=>{const k='m'+sig(m); if(kill.includes(k))return;
        if(!(t.matches||[]).some(o=>sig(o)===sig(m)))(t.matches=t.matches||[]).push(m)});
      t.notes&&t.notes.sort((a,b)=>a.at-b.at);
      // capabilities: ticked by anyone wins (an unticked box means "didn't see it", not "no")
      t.caps=Object.assign({},t.caps||{},inc.caps||{});
      if(inc.star)t.star=true; if(inc.dnp)t.dnp=true;
      // remember what this device reported, for conflict detection
      const r=DB.remote[num]=DB.remote[num]||{};
      r[dev]={scout:row.scout||'(unnamed)',at:row.updated_at,
              f:{name:inc.name,drive:inc.drive,rw:inc.rw,rl:inc.rl,robot:inc.robot},
              rates:inc.rates||{}};
      t.from=row.scout||t.from; t.gotAt=Date.now();
      this.settle(t);
    });
    save();                       // muted: merged data is not pushed back out
    this.mute=false;
    (DB.teams||[]).forEach(t=>{const n=(t.num||'').trim();if(n)this.pushed[n]=t.upd});
    put(SEEN,this.pushed);
    if(typeof render==='function')render();
  },

  // every field that can disagree: label + how to read it off a device record
  FIELDS(){return [
    ['name','Team name',d=>d.f.name],['drive','Drivetrain',d=>d.f.drive],
    ['robot','Robot description',d=>d.f.robot],
    ['rw','Robot width',d=>d.f.rw],['rl','Robot length',d=>d.f.rl],
    ['rate:scoring','Scoring output',d=>d.rates.scoring],
    ['rate:autoRate','Auto reliability',d=>d.rates.autoRate],
    ['rate:driver','Driver skill',d=>d.rates.driver],
    ['rate:speed','Cycle speed',d=>d.rates.speed],
    ['rate:reliab','Mechanical reliability',d=>d.rates.reliab],
    ['rate:defRate','Defense',d=>d.rates.defRate]];
  },
  getLocal(t,key){return key.startsWith('rate:')?(t.rates||{})[key.slice(5)]:t[key]},
  setLocal(t,key,v){if(key.startsWith('rate:'))(t.rates=t.rates||{})[key.slice(5)]=v; else t[key]=v},

  // what each device said about one field, as {value: [scout names]}
  votes(num,key){
    const devs=(DB.remote||{})[num]||{}, get=(this.FIELDS().find(f=>f[0]===key)||[])[2];
    const out={};
    Object.values(devs).forEach(d=>{let v;try{v=get(d)}catch(e){v=undefined}
      if(v===undefined||v===null||v==='')return;
      (out[String(v)]=out[String(v)]||[]).push(d.scout)});
    return out;
  },

  // apply everything that is unanimous; leave real disagreements for the pit to decide
  settle(t){
    const num=(t.num||'').trim(); if(!num)return;
    this.FIELDS().forEach(([key])=>{
      const v=this.votes(num,key), vals=Object.keys(v);
      if(!vals.length)return;
      const chosen=(DB.resolved||{})[num+'|'+key];
      const cur=this.getLocal(t,key), base=(t.base||{})[key];
      // typed here in the pit since the last merge: the human wins, never overwrite
      if(cur!==undefined&&cur!==''&&String(cur)!==String(base===undefined?'':base)&&base!==undefined)return;
      let pick=null;
      if(vals.length===1)pick=vals[0];
      else if(chosen!==undefined&&vals.includes(String(chosen)))pick=String(chosen);
      if(pick===null)return;                       // unresolved conflict: leave it alone
      const typed=key.startsWith('rate:')||key==='rw'||key==='rl'?Number(pick):pick;
      this.setLocal(t,key,typed); (t.base=t.base||{})[key]=typed;
    });
  },

  // [{num, key, label, votes}] for everything still in disagreement
  conflicts(){
    const out=[];
    Object.keys(DB.remote||{}).forEach(num=>{
      this.FIELDS().forEach(([key,label])=>{
        const v=this.votes(num,key), vals=Object.keys(v);
        if(vals.length<2)return;
        const chosen=(DB.resolved||{})[num+'|'+key];
        if(chosen!==undefined&&vals.includes(String(chosen)))return;
        out.push({num:num,key:key,label:label,votes:v});
      });
    });
    return out.sort((a,b)=>(a.num>b.num?1:a.num<b.num?-1:0));
  },

  resolve(num,key,val){
    DB.resolved=DB.resolved||{}; DB.resolved[num+'|'+key]=val;
    const t=DB.teams.find(x=>(x.num||'').trim()===num);
    if(t){const typed=key.startsWith('rate:')||key==='rw'||key==='rl'?Number(val):val;
      this.setLocal(t,key,typed); (t.base=t.base||{})[key]=typed; t.upd=Date.now()}
    save(); if(typeof render==='function')render();
  },

  // the pit deleting a merged row must stop it coming back on the next poll
  killed(num,kind,obj){
    DB.killed=DB.killed||{};
    const k=kind+(kind==='n'?obj.at+obj.txt:JSON.stringify(obj));
    (DB.killed[num]=DB.killed[num]||[]).push(k);
  },

  /* ---------- status chip ---------- */
  paint(){
    const el=document.getElementById('syncchip'); if(!el)return;
    if(!this.ready()){
      const w=this.why();
      el.textContent=(w==='not switched on')?'Sync off':('Sync off \u2014 '+w);
      el.title='Save / Load \u2192 Live sync: '+w;
      el.style.color=(w==='not switched on')?'var(--dim)':'var(--warn)';
      el.style.borderColor=(w==='not switched on')?'var(--line)':'var(--warn)';
      return}
    el.title='';
    const n=this.out.length;
    let txt, col;
    if(this.state==='error'){txt='Sync error';col='var(--bad)'}
    else if(n){txt=n+' waiting';col='var(--warn)'}
    else if(this.state==='offline'){txt='Offline';col='var(--warn)'}
    else{const c=(typeof SYNC!=='undefined'?0:0),n2=(this.cfg.mode==='pit'?SYNC.conflicts().length:0);
      txt=this.cfg.mode==='pit'?('Pit'+(n2?' \u2022 '+n2+' to decide':'')):'Synced'; col=n2?'var(--warn)':'var(--good)'}
    el.textContent=(this.cfg.receiver?'● ':'')+txt;
    el.style.color=col; el.style.borderColor=col;
  },
  info(){
    if(!this.ready())return 'Not configured.';
    return [this.cfg.mode==='pit'?'Mode: PIT (pulls every 4s, pushes its own edits)':'Mode: SCOUT (pushes every 4s)',
      'Device: '+this.cfg.device.slice(0,8),
      'Queued: '+this.out.length,
      'Last contact: '+(this.lastOk?new Date(this.lastOk).toLocaleTimeString():'never'),
      this.cfg.mode==='pit'?'Rows pulled this session: '+this.pulled:'',
      this.cfg.mode==='pit'?'Open conflicts: '+this.conflicts().length:'',
      this.lastErr?'Last error: '+this.lastErr:''].filter(Boolean).join('\n');
  }
};
window.SYNC=S;
if(document.readyState!=='loading')S.init(); else addEventListener('DOMContentLoaded',()=>S.init());
})();
