export const WAKE_META:string;
export function startCopilotWake(send:(prompt:string)=>unknown):Promise<{socket:string;secret:string;close():void}>;
export function attach(joinSession:(config:any)=>Promise<any>):Promise<{session:any;wake:{socket:string;secret:string;close():void}}>;
