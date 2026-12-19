"use strict";
const modes = ["background", "watch", "record", "direct"];
const parts = ["main", "desktop", "chrome", "human", "jobs", "routines", "watches", "api", "version"];
const RUN = {
  name: "run", risk: "high",
  description: "Desktop & signed-in browser automation (use when requested; preferred over CUA; use Browser for web). Run unmodified Slipwing JavaScript (desktop.*, web.*, visible.*). Read guide first. Default background; real input needs explicit consent and allow_input=true. An approval window opens automatically and this call waits; do not ask the user to open settings or replay it. Provide approval_description naming the target and action. Ask before send/delete/pay and use allow_final only for the approved final action; it requires its own confirmation. The user may opt in to waive further approvals for the rest of this same turn; never assume that waiver exists and keep asking before new kinds of actions. One bounded run; preparation, approval and execution share at most 40s (approval at most 25s), with additional time reserved for cleanup below the host 60s dispatch limit. Legacy timeout_ms up to 90000 is accepted but capped at 40000. No detached jobs. Stop on uncertain delivery; inspect before retrying.",
  schema: {type:"object", additionalProperties:false, required:["script"], properties:{
    script:{type:"string",minLength:1,maxLength:65536},
    args:{type:"object",additionalProperties:true},
    approval_description:{type:"string",minLength:1,maxLength:500,description:"Plain-language target and exact action for the approval window; not a permission grant."},
    mode:{type:"string",enum:modes,default:"background"},
    browser:{type:"string",enum:["clean","chrome","space"],default:"clean"},
    session:{type:"string",maxLength:100},
    allow_input:{type:"boolean",default:false}, allow_final:{type:"boolean",default:false},
    timeout_ms:{type:"integer",minimum:1000,maximum:90000,default:40000,description:"Whole-call active budget including preparation and approval; capped at 40000ms. Legacy values through 90000 remain accepted. Cleanup follows cancellation."}
  }}
};
const GUIDE = {name:"guide",risk:"low",description:"Read the installed original Slipwing guide or API; no desktop input. Jobs, watches, persistent permissions and detached runs are not exposed by this plugin.",schema:{type:"object",additionalProperties:false,properties:{part:{type:"string",enum:parts,default:"main"}}}};
const STOP = {name:"stop",risk:"low",description:"Cancel this plugin's running CLI and its child processes; revoke one-use and turn grants. Panel Start is required to resume.",schema:{type:"object",additionalProperties:false,properties:{}}};
function invalid(message) { return Object.assign(new Error(message),{code:"INVALID_ARGS"}); }
function object(value) { return value !== null && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype; }
function keys(value, allowed) { if(!object(value)) throw invalid("Expected an object."); for(const key of Object.keys(value)) if(!allowed.includes(key)) throw invalid("Unknown argument: "+key); }
function validateRun(raw) {
  keys(raw,Object.keys(RUN.schema.properties));
  if(typeof raw.script!=="string" || !raw.script.trim() || raw.script.length>65536) throw invalid("script must contain 1..65536 characters.");
  if(raw.args!==undefined && (!object(raw.args) || JSON.stringify(raw.args).length>65536)) throw invalid("args must be an object of at most 65536 JSON characters.");
  if(raw.approval_description!==undefined && (typeof raw.approval_description!=="string" || !raw.approval_description.trim() || raw.approval_description.length>500)) throw invalid("approval_description must contain 1..500 characters.");
  for(const key of ["allow_input","allow_final"]) if(raw[key]!==undefined && typeof raw[key]!=="boolean") throw invalid(key+" must be boolean.");
  const mode=raw.mode??"background", browser=raw.browser??"clean", timeoutMs=raw.timeout_ms??40000;
  if(!modes.includes(mode)|| !["clean","chrome","space"].includes(browser)) throw invalid("Unknown mode or browser.");
  if(raw.session!==undefined && (typeof raw.session!=="string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(raw.session))) throw invalid("session must be a short identifier.");
  if(raw.session && browser!=="clean") throw invalid("session and signed-in browser are mutually exclusive.");
  if(!Number.isInteger(timeoutMs)||timeoutMs<1000||timeoutMs>90000) throw invalid("timeout_ms must be 1000..90000.");
  if(mode!=="background" && raw.allow_input!==true) throw invalid("A foreground mode also requires allow_input=true and a panel grant.");
  return {command:"run",script:raw.script,args:raw.args??{},approvalDescription:raw.approval_description,mode,browser,session:raw.session,allowInput:raw.allow_input===true,allowFinal:raw.allow_final===true,timeoutMs};
}
function validateGuide(raw={}) { keys(raw,["part"]); const part=raw.part??"main"; if(!parts.includes(part)) throw invalid("Unknown guide part."); return {command:part==="api"?"api":part==="version"?"version":"guide",args:part==="main"?{}:{part},timeoutMs:10000}; }
module.exports={RUN,GUIDE,STOP,validateRun,validateGuide};
