// Adds ChatHub to GitHub Copilot CLI: the MCP entry, the wake extension and the experimental
// setting that extensions need. Other Copilot servers and settings are preserved.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

process.umask(0o077);
const root=resolve(import.meta.dirname,'..'),home=process.env.COPILOT_HOME??join(homedir(),'.copilot');
const stamp=new Date().toISOString().replace(/[^0-9]/g,'');
function read(path:string):any {
  if(!existsSync(path))return {};
  const {config,error}=ts.parseConfigFileTextToJson(path,readFileSync(path,'utf8'));
  if(error||!config)throw new Error(`${path} is not valid JSON; refusing to change it`);
  return config;
}
function save(path:string,text:string) {
  if(existsSync(path)){
    if(readFileSync(path,'utf8')===text)return;
    copyFileSync(path,`${path}.relay-backup-${stamp}`);
  }
  writeFileSync(path,text,{mode:0o600});console.log(`Updated ${path}`);
}
const json=(value:unknown)=>JSON.stringify(value,null,2)+'\n';
mkdirSync(home,{recursive:true});
const mcpPath=join(home,'mcp-config.json'),mcp=read(mcpPath);
mcp.mcpServers={...mcp.mcpServers,'conversation-hub':{type:'local',command:process.execPath,args:[join(root,'apps/mcp/main.ts')],tools:['*'],env:{
  HUB_URL:process.env.HUB_URL??'http://127.0.0.1:4310',HUB_DATA_DIR:join(root,'data'),
  HUB_STATE_DIR:join(homedir(),'.local/share/relay/copilot'),HUB_ADAPTER:'copilot-extension'}}};
const settingsPath=join(home,'settings.json'),settings=read(settingsPath);
const folder=join(home,'extensions/conversation-hub');mkdirSync(folder,{recursive:true});
save(mcpPath,json(mcp));
if(settings.experimental!==true)save(settingsPath,json({...settings,experimental:true}));
save(join(folder,'extension.mjs'),`// Installed by scripts/install-copilot.ts. Wakes this Copilot session for ChatHub messages.
import { joinSession } from '@microsoft/copilot-sdk/extension';
import { attach } from ${JSON.stringify(pathToFileURL(join(root,'shared/copilot-wake.mjs')).href)};
await attach(joinSession);
`);
console.log('Start a new Copilot CLI session, approve launching the "conversation-hub" extension, then ask it to join a ChatHub conversation.');
