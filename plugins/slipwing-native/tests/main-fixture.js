"use strict";
const fs=require("node:fs");
const argv=process.argv.slice(2);
if(argv.includes("--api")||argv[0]==="skill"){console.log("Original fixture guide");process.exit(0);}
if(argv[0]==="--version"){console.log(JSON.stringify({ok:true,version:"fixture"}));process.exit(0);}
const option=name=>argv[argv.indexOf(name)+1];
const args=JSON.parse(fs.readFileSync(option("--args-file"),"utf8"));
if(args.ready){fs.writeFileSync(args.ready,"ready");setInterval(()=>{},1000);}
else if(args.fail){console.log(JSON.stringify({ok:false,code:"CLICK_UNCONFIRMED",error:"Inspect before retrying."}));process.exitCode=1;}
else{console.log(JSON.stringify({ok:true,data:{result:{argv,script:fs.readFileSync(option("--file"),"utf8"),args},mode:option("--mode")}}));}
