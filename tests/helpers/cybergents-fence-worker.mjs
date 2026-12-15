import {OperationsStore} from '../../server/operations-store.mjs';
import {applyCybergentsFence} from '../../server/operations-cybergents-fencing.mjs';
const store=new OperationsStore(process.argv[2]);
try{const ack=applyCybergentsFence(store,JSON.parse(process.argv[3]));console.log(JSON.stringify({ok:true,ack}));}
catch(error){console.log(JSON.stringify({ok:false,code:error.code??'ERROR'}));}
finally{store.close();}
