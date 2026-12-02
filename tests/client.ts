
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

export async function listen(server:Server):Promise<string> {
  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject);
    server.listen(0,'127.0.0.1',()=>{
      server.off('error',reject);
      resolve();
    });
  });
  return 'http://127.0.0.1:'+(server.address() as AddressInfo).port;
}

export async function shutdown(server:Server):Promise<void> {
  await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
}
