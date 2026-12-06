// Copy standard MCP definitions locally; private environment values never go to stdout.
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';

process.umask(0o077);
const home=process.env.COPILOT_HOME??join(homedir(),'.copilot');
const source=process.env.HUB_MCP_SOURCE??join(homedir(),'.codex/config.toml');
const servers=JSON.parse(execFileSync('python3',['-c','import json,sys,tomllib; print(json.dumps(tomllib.load(open(sys.argv[1],"rb")).get("mcp_servers",{})))',source],{encoding:'utf8'}));
const path=join(home,'mcp-config.json');
const parsed=existsSync(path)?ts.parseConfigFileTextToJson(path,readFileSync(path,'utf8')):{config:{}};
if(parsed.error||!parsed.config)throw new Error('Invalid Copilot MCP config; refusing to overwrite it');
const config=parsed.config;config.mcpServers??={};
const installed:string[]=[],skipped:string[]=[];
for(const [name,value] of Object.entries(servers)){
  const server=value as any;
  // Hub uses its own installer and host adapter, not Codex's session credentials.
  if(name==='conversation-hub')continue;
  if(server.enabled===false){skipped.push(name+' (disabled in source)');continue;}
  if(server.command?.startsWith('/')&&!existsSync(server.command)){skipped.push(name+' (missing executable)');continue;}
  if(!server.command){skipped.push(name+' (not a local stdio definition)');continue;}
  const entry:any={type:'local',command:server.command,args:server.args??[],tools:['*']};
  if(server.env)entry.env={...server.env};
  if(server.cwd)entry.cwd=server.cwd;
  if(server.startup_timeout_sec)entry.timeout=server.startup_timeout_sec*1000;
  config.mcpServers[name]=entry;installed.push(name);
}
mkdirSync(home,{recursive:true,mode:0o700});
const content=JSON.stringify(config,null,2)+'\n';
if(!existsSync(path)||readFileSync(path,'utf8')!==content){
  if(existsSync(path)){
    const backup=path+'.servers-backup-'+Date.now();copyFileSync(path,backup);chmodSync(backup,0o600);
    console.log('Saved private backup: '+backup);
  }
  writeFileSync(path,content,{mode:0o600});chmodSync(path,0o600);
}
console.log('Portable definitions configured: '+installed.join(', '));
console.log('Skipped: '+skipped.join(', '));
if(installed.includes('node_repl'))console.log('node_repl configured; Codex-specific browser/desktop services need separate host validation.');
