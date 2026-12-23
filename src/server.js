require("dotenv").config();
const express = require("express");
const helmet = require("helmet");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const { Pool } = require("pg");
const nodemailer = require("nodemailer");
const rateLimit = require("express-rate-limit");
const crypto = require("crypto");
const path = require("path");

const app = express();
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: true } : undefined,
  max: Number(process.env.PG_POOL_MAX || 2),
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 10000,
  allowExitOnIdle: true
});
const isProd = process.env.NODE_ENV === "production";
if (isProd && (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32)) {
  throw new Error("SESSION_SECRET must be at least 32 characters in production");
}
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const domains = (process.env.ALLOWED_EMAIL_DOMAINS || "").split(",").map(x=>x.trim().toLowerCase()).filter(Boolean);
if (!domains.length) throw new Error("Set ALLOWED_EMAIL_DOMAINS to your company's email domains");

let graphTokenCache = { token: null, expiresAt: 0 };
async function sendHelpdeskMail({to, subject, text}) {
  if ((process.env.MAIL_PROVIDER || "smtp").toLowerCase() === "graph") {
    const tenant = process.env.GRAPH_TENANT_ID;
    const clientId = process.env.GRAPH_CLIENT_ID;
    const clientSecret = process.env.GRAPH_CLIENT_SECRET;
    const sender = process.env.GRAPH_SENDER;
    if (!tenant || !clientId || !clientSecret || !sender) {
      throw new Error("Microsoft Graph mail configuration is incomplete");
    }
    if (!graphTokenCache.token || Date.now() >= graphTokenCache.expiresAt) {
      const tokenResponse = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
        method: "POST",
        headers: {"content-type":"application/x-www-form-urlencoded"},
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          scope: "https://graph.microsoft.com/.default",
          grant_type: "client_credentials"
        })
      });
      const tokenData = await tokenResponse.json();
      if (!tokenResponse.ok || !tokenData.access_token) {
        throw new Error("Microsoft Graph token request failed: " + (tokenData.error || tokenResponse.status));
      }
      graphTokenCache = {token:tokenData.access_token, expiresAt:Date.now()+Math.max(60,Number(tokenData.expires_in||3600)-120)*1000};
    }
    const response = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(sender)}/sendMail`, {
      method: "POST",
      headers: {"authorization":`Bearer ${graphTokenCache.token}`,"content-type":"application/json"},
      body: JSON.stringify({
        message: {
          subject,
          body: {contentType:"Text",content:text},
          toRecipients: [{emailAddress:{address:to}}],
          from: {emailAddress:{address:sender}}
        },
        saveToSentItems: false
      })
    });
    if (!response.ok) {
      const detail = await response.text();
      throw new Error("Microsoft Graph sendMail failed: " + response.status + " " + detail.slice(0,500));
    }
    return;
  }
  const smtp = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === "true",
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
  });
  return smtp.sendMail({from:process.env.MAIL_FROM,to,subject,text});
}
const appBase = process.env.APP_BASE_URL || "http://localhost:3000";
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(helmet({
  contentSecurityPolicy: { directives: {
    defaultSrc:["'self'"], styleSrc:["'self'","'unsafe-inline'"],
    scriptSrc:["'self'"], imgSrc:["'self'","data:"], objectSrc:["'none'"],
    baseUri:["'self'"], frameAncestors:["'none'"], formAction:["'self'"]
  }},
  referrerPolicy:{policy:"strict-origin-when-cross-origin"}
}));
app.use(express.urlencoded({extended:false,limit:"20kb"}));
app.use(express.json({limit:"20kb"}));
app.use(session({
  name:"ithelpdesk.sid", secret:process.env.SESSION_SECRET || "local-development-secret-only",
  resave:false,saveUninitialized:false,
  store:new PgSession({pool,tableName:"user_sessions",createTableIfMissing:false}),
  cookie:{httpOnly:true,secure:isProd,sameSite:"lax",maxAge:8*60*60*1000}
}));
app.use((req,res,next)=>{
  if(!req.session.csrf) req.session.csrf=crypto.randomBytes(32).toString("hex");
  res.locals.csrf=req.session.csrf;
  next();
});
const csrf=(req,res,next)=>{
  const supplied=req.get("x-csrf-token") || req.body._csrf;
  if(!supplied || !req.session.csrf ||
     Buffer.byteLength(String(supplied)) !== Buffer.byteLength(String(req.session.csrf)) ||
     !crypto.timingSafeEqual(Buffer.from(String(supplied)),Buffer.from(String(req.session.csrf))))
    return res.status(403).send(page("Request blocked","<section class='panel'><h1>Security check failed</h1><p>Refresh the page and try again.</p></section>",req));
  next();
};
// Shared PostgreSQL rate-limit store: unlike an in-memory store, counts are
// consistent across separate Vercel serverless invocations and regions.
class PgRateLimitStore {
  constructor(prefix) { this.prefix = prefix; this.windowMs = 15 * 60 * 1000; }
  init(options) { this.windowMs = options.windowMs; }
  async increment(key) {
    const result = await pool.query(
      `INSERT INTO api_rate_limits(rate_key,hits,reset_at)
       VALUES($1,1,NOW()+($2 * INTERVAL '1 millisecond'))
       ON CONFLICT(rate_key) DO UPDATE SET
         hits=CASE WHEN api_rate_limits.reset_at <= NOW() THEN 1 ELSE api_rate_limits.hits+1 END,
         reset_at=CASE WHEN api_rate_limits.reset_at <= NOW() THEN EXCLUDED.reset_at ELSE api_rate_limits.reset_at END
       RETURNING hits,reset_at`,
      [this.prefix + String(key), this.windowMs]
    );
    return { totalHits: Number(result.rows[0].hits), resetTime: new Date(result.rows[0].reset_at) };
  }
  async decrement(key) {
    await pool.query('UPDATE api_rate_limits SET hits=GREATEST(hits-1,0) WHERE rate_key=$1', [this.prefix + String(key)]);
  }
  async resetKey(key) {
    await pool.query('DELETE FROM api_rate_limits WHERE rate_key=$1', [this.prefix + String(key)]);
  }
}
const limit=(windowMs,limitCount,prefix)=>rateLimit({windowMs,limit:limitCount,standardHeaders:"draft-7",legacyHeaders:false,store:new PgRateLimitStore(prefix)});
const publicLimit=limit(15*60*1000,12,"public:");
const otpLimit=limit(15*60*1000,4,"otp:");
const adminLimit=limit(15*60*1000,8,"admin:");
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const allowedEmail=email=>{
 const e=String(email||"").trim().toLowerCase();
 const at=e.lastIndexOf("@");
 return at>0 && domains.includes(e.slice(at+1)) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
};
const hashCode=(email,code)=>crypto.createHmac("sha256",process.env.SESSION_SECRET).update(email.toLowerCase()+":"+code).digest("hex");
function page(title,body,req,admin=false){
 return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · IT Helpdesk</title><link rel="stylesheet" href="/style.css"></head><body><header><a class="brand" href="/">IT Helpdesk Ticketing</a><nav><a href="/">Submit request</a><a href="/my-tickets">My tickets</a>${admin?'<a href="/admin">Admin</a><form method="post" action="/admin/logout"><input type="hidden" name="_csrf" value="'+esc(req.session.csrf)+'"><button class="link">Sign out</button></form>':'<a href="/admin/login">IT staff</a>'}</nav></header><main>${body}</main><footer>Company IT Service Desk · Do not include passwords, authentication codes or confidential data in ticket descriptions.</footer></body></html>`;
}
const token=req=>`<input type="hidden" name="_csrf" value="${esc(req.session.csrf)}">`;
const adminOnly=(req,res,next)=>req.session.admin?next():res.redirect("/admin/login");
const verified=(req,res,next)=>req.session.verifiedEmail?next():res.redirect("/");

app.get("/healthz",async(req,res)=>{try{await pool.query("SELECT 1");res.json({status:"ok"});}catch(e){res.status(503).json({status:"unavailable"});}});
app.get("/",(req,res)=>res.send(page("Submit a ticket",`
<section class="hero"><p class="eyebrow">EMPLOYEE IT SUPPORT</p><h1>How can we help?</h1><p>Submit an IT request from the office, home or while travelling. No company VPN is required.</p></section>
<section class="panel"><h2>Verify your work email</h2><p class="muted">We will send a one-time verification code to your company email address.</p>
<form method="post" action="/verify/request" class="stack">${token(req)}<label>Company work email<input type="email" name="email" maxlength="254" required autocomplete="email" placeholder="you@company.com"></label><button class="primary">Send verification code</button></form></section>`,req)));
app.post("/verify/request",otpLimit,csrf,async(req,res)=>{
 const email=String(req.body.email||"").trim().toLowerCase();
 if(!allowedEmail(email)) return res.status(400).send(page("Email not eligible",`<section class="panel"><h2>Use an approved company email</h2><p>This portal accepts the configured company email domains only.</p><a href="/">Try again</a></section>`,req));
 const code=String(crypto.randomInt(0,1000000)).padStart(6,"0");
 const ttl=Number(process.env.OTP_TTL_MINUTES||10);
 await pool.query("DELETE FROM email_verifications WHERE email=$1 OR expires_at < NOW()",[email]);
 await pool.query("INSERT INTO email_verifications(email,code_hash,expires_at) VALUES($1,$2,NOW()+($3 || ' minutes')::interval)",[email,hashCode(email,code),String(ttl)]);
 try{
   await sendHelpdeskMail({to:email,subject:"Your IT Helpdesk verification code",text:`Your IT Helpdesk verification code is ${code}. It expires in ${ttl} minutes. If you did not request this, you can ignore this email.`});
 }catch(e){console.error("Verification email delivery failed",e.message);return res.status(503).send(page("Email unavailable","<section class='panel'><h2>Verification email could not be sent</h2><p>Please try again later or contact IT through your usual channel.</p></section>",req));}
 req.session.pendingEmail=email;
 res.send(page("Verify email",`<section class="panel narrow"><h1>Check your inbox</h1><p>We sent a six-digit code to <b>${esc(email)}</b>. The code expires in ${ttl} minutes.</p><form method="post" action="/verify/confirm" class="stack">${token(req)}<label>Verification code<input name="code" inputmode="numeric" pattern="[0-9]{6}" minlength="6" maxlength="6" required autocomplete="one-time-code"></label><button class="primary">Verify email</button></form><p class="muted"><a href="/">Use another email</a></p></section>`,req));
});
app.post("/verify/confirm",otpLimit,csrf,async(req,res)=>{
 const email=req.session.pendingEmail,code=String(req.body.code||"");
 if(!email||!/^\d{6}$/.test(code))return res.status(400).send(page("Verification failed",'<section class="panel"><h2>Code invalid or expired</h2><a href="/">Start again</a></section>',req));
 const result=await pool.query("SELECT * FROM email_verifications WHERE email=$1 ORDER BY created_at DESC LIMIT 1",[email]);
 const record=result.rows[0];
 if(!record||new Date(record.expires_at)<new Date()||record.attempts>=Number(process.env.OTP_MAX_ATTEMPTS||5)||!crypto.timingSafeEqual(Buffer.from(record.code_hash),Buffer.from(hashCode(email,code)))){
   if(record)await pool.query("UPDATE email_verifications SET attempts=attempts+1 WHERE id=$1",[record.id]);
   return res.status(400).send(page("Verification failed",`<section class="panel"><h2>Code invalid or expired</h2><p>Request a new code and try again.</p><a href="/">Start again</a></section>`,req));
 }
 await pool.query("DELETE FROM email_verifications WHERE email=$1",[email]);
 req.session.verifiedEmail=email;delete req.session.pendingEmail;
 res.redirect("/new-ticket");
});
app.get("/new-ticket",verified,(req,res)=>res.send(page("New ticket",`
<section class="hero"><p class="eyebrow">VERIFIED EMPLOYEE</p><h1>Create an IT support ticket</h1><p>Verified as ${esc(req.session.verifiedEmail)}</p></section>
<section class="panel"><form method="post" action="/tickets" class="grid">${token(req)}
<label>Your name *<input name="name" maxlength="100" required></label><label>Department / location<input name="department" maxlength="100"></label>
<label>Category *<select name="category"><option>Hardware</option><option>Software</option><option>Network / VPN</option><option>Email / Collaboration</option><option>Printer</option><option>Account / Access</option><option>Other</option></select></label>
<label>Priority *<select name="priority"><option>Normal</option><option>Low</option><option>High</option><option>Urgent</option></select></label>
<label class="wide">Subject *<input name="subject" maxlength="160" required></label><label class="wide">Description *<textarea name="description" rows="6" maxlength="5000" required></textarea></label>
<div class="wide"><button class="primary">Submit ticket</button></div></form></section>`,req)));
app.post("/tickets",publicLimit,csrf,verified,async(req,res)=>{
 const {name,department,category,priority,subject,description}=req.body;
 if(!name?.trim()||!subject?.trim()||!description?.trim())return res.status(400).send(page("Missing details","<section class='panel'><h2>Please complete required fields.</h2><a href='/new-ticket'>Go back</a></section>",req));
 const ref="HD-"+crypto.randomBytes(4).toString("hex").toUpperCase();
 const p=["Low","Normal","High","Urgent"].includes(priority)?priority:"Normal";
 await pool.query("INSERT INTO tickets(reference,requester_email,requester_name,department,category,subject,description,priority) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",[ref,req.session.verifiedEmail,name.trim(),String(department||"").trim(),category,subject.trim(),description.trim(),p]);
 await pool.query("INSERT INTO audit_log(actor,action,ticket_reference) VALUES($1,'ticket.created',$2)",[req.session.verifiedEmail,ref]);
 req.session.lastTicketEmail=req.session.verifiedEmail;
 res.send(page("Ticket created",`<section class="panel success"><p class="eyebrow">REQUEST RECEIVED</p><h1>Your ticket has been submitted.</h1><p>Reference number</p><div class="reference">${esc(ref)}</div><p>Use My tickets to review your requests.</p><a class="button" href="/my-tickets">View my tickets</a></section>`,req));
});
app.get("/my-tickets",verified,async(req,res)=>{
 const result=await pool.query("SELECT reference,subject,category,priority,status,created_at,updated_at FROM tickets WHERE requester_email=$1 ORDER BY created_at DESC LIMIT 100",[req.session.verifiedEmail]);
 const rows=result.rows.map(t=>`<tr><td><b>${esc(t.reference)}</b></td><td>${esc(t.subject)}<small>${esc(t.category)}</small></td><td>${esc(t.priority)}</td><td><span class="tag">${esc(t.status)}</span></td><td>${esc(new Date(t.created_at).toLocaleDateString())}</td></tr>`).join("");
 res.send(page("My tickets",`<section class="hero"><h1>My tickets</h1><p>Requests submitted using ${esc(req.session.verifiedEmail)}</p></section><section class="panel"><div class="tablewrap"><table><thead><tr><th>Reference</th><th>Issue</th><th>Priority</th><th>Status</th><th>Created</th></tr></thead><tbody>${rows||'<tr><td colspan="5">No tickets found.</td></tr>'}</tbody></table></div><p><a href="/new-ticket">＋ Create another ticket</a></p></section>`,req));
});
app.get("/admin/login",(req,res)=>res.send(page("IT staff login",`<section class="panel narrow"><h1>IT staff sign in</h1><form method="post" action="/admin/login" class="stack">${token(req)}<label>Username<input name="username" required autocomplete="username"></label><label>Password<input type="password" name="password" required autocomplete="current-password"></label><button class="primary">Sign in</button></form></section>`,req)));
function verifyPassword(password,stored){
 const [salt,expected]=String(stored||"").split("$");
 if(!salt||!expected)return false;
 const actual=crypto.scryptSync(password,salt,64).toString("hex");
 return actual.length===expected.length&&crypto.timingSafeEqual(Buffer.from(actual),Buffer.from(expected));
}
app.post("/admin/login",adminLimit,csrf,async(req,res)=>{
 if(req.body.username!==process.env.ADMIN_USERNAME||!verifyPassword(req.body.password||"",process.env.ADMIN_PASSWORD_HASH))
  return res.status(401).send(page("Login failed","<section class='panel narrow'><h2>Sign in failed</h2><p>Check your credentials.</p><a href='/admin/login'>Try again</a></section>",req));
 req.session.regenerate(err=>{if(err)return res.sendStatus(500);req.session.admin=true;req.session.csrf=crypto.randomBytes(32).toString("hex");res.redirect("/admin");});
});
app.post("/admin/logout",csrf,adminOnly,(req,res)=>req.session.destroy(()=>res.redirect("/")));
app.get("/admin",adminOnly,async(req,res)=>{
 const result=await pool.query("SELECT * FROM tickets ORDER BY CASE status WHEN 'Open' THEN 0 WHEN 'In Progress' THEN 1 ELSE 2 END,created_at DESC LIMIT 500");
 const counts=await pool.query("SELECT status,COUNT(*)::int AS count FROM tickets GROUP BY status");
 const n=s=>counts.rows.find(x=>x.status===s)?.count||0;
 const rows=result.rows.map(t=>`<tr><td><b>${esc(t.reference)}</b><small>${esc(new Date(t.created_at).toLocaleString())}</small></td><td>${esc(t.requester_name)}<small>${esc(t.requester_email)} · ${esc(t.department)}</small></td><td><b>${esc(t.subject)}</b><small>${esc(t.category)} · ${esc(t.description)}</small></td><td>${esc(t.priority)}</td><td><form method="post" action="/admin/tickets/${t.id}/update">${token(req)}<select name="status">${["Open","In Progress","Waiting for User","Resolved","Closed"].map(s=>`<option ${t.status===s?"selected":""}>${s}</option>`).join("")}</select><input name="assigned_to" placeholder="Assign technician" value="${esc(t.assigned_to)}" maxlength="100"><button class="tiny">Save</button></form></td></tr>`).join("");
 res.send(page("Admin dashboard",`<section class="hero"><p class="eyebrow">INTERNAL IT TEAM</p><h1>Helpdesk dashboard</h1><p>Employee requests from all locations.</p></section><div class="metrics"><div><b>${result.rows.length}</b><span>Recent tickets</span></div><div><b>${n("Open")}</b><span>Open</span></div><div><b>${n("In Progress")}</b><span>In progress</span></div><div><b>${n("Resolved")}</b><span>Resolved</span></div></div><section class="panel"><h2>Ticket queue</h2><div class="tablewrap"><table><thead><tr><th>Reference</th><th>Employee</th><th>Issue</th><th>Priority</th><th>Status / assignment</th></tr></thead><tbody>${rows||'<tr><td colspan="5">No tickets yet.</td></tr>'}</tbody></table></div></section>`,req,true));
});
app.post("/admin/tickets/:id/update",csrf,adminOnly,async(req,res)=>{
 const allowed=["Open","In Progress","Waiting for User","Resolved","Closed"];
 if(!allowed.includes(req.body.status))return res.status(400).send("Invalid status");
 const result=await pool.query("UPDATE tickets SET status=$1,assigned_to=$2,updated_at=NOW() WHERE id=$3 RETURNING reference",[req.body.status,String(req.body.assigned_to||"").trim().slice(0,100),req.params.id]);
 if(result.rowCount)await pool.query("INSERT INTO audit_log(actor,action,ticket_reference,details) VALUES($1,'ticket.updated',$2,$3)",[req.session.adminUser||process.env.ADMIN_USERNAME,result.rows[0].reference,JSON.stringify({status:req.body.status,assigned_to:req.body.assigned_to||""})]);
 res.redirect("/admin");
});
app.use(express.static(path.join(__dirname,"../public"),{index:false,fallthrough:true}));
app.use((req,res)=>res.status(404).send(page("Not found","<section class='panel'><h1>Page not found</h1><a href='/'>Return to helpdesk</a></section>",req)));
app.use((err,req,res,next)=>{console.error("Request error",err);res.status(500).send(page("Server error","<section class='panel'><h1>Something went wrong</h1><p>Please try again later.</p></section>",req));});
if (require.main === module) {
  app.listen(Number(process.env.PORT || 3000), "0.0.0.0", () => console.log("IT Helpdesk listening locally"));
}

module.exports = app;
