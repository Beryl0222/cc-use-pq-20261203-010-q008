
import { guard, type Raster } from '../raster.js';
import { layout, transform } from '../transform/lifting.js';
import { partition, cursors } from '../transform/blocks.js';
import { type Archive, unpack } from './archive.js';
import { nextBlock, type BlockState } from './ledger.js';
import { decodeMixedArchive } from '../mixed/engine.js';

export interface Decoded {
  raster: Raster;
  clipped: number;
  packets: number;
  blockCount: number;
  activeBlocks: number;
  unfinishedBlocks: number;
}

export function readCoefficients(archive: Archive, packetLimit=archive.packets.length) {
  const {width,height,levels,block}=archive.header;
  const plan=layout(width,height,levels);
  const blocks=partition(plan,block);
  const state=new Map<number,BlockState>();
  guard(Number.isSafeInteger(packetLimit) && packetLimit>=0 && packetLimit<=archive.packets.length,
    '细化层数量越界');
  for(let i=0;i<packetLimit;i++) {
    const packet=archive.packets[i];
    const entry=blocks[packet.block];
    guard(entry,'封装存在未知系数块');
    state.set(packet.block,nextBlock(state.get(packet.block),packet,entry));
  }
  const coefficients=new Int32Array(width*height);
  for(const item of state.values()) {
    const offsets=cursors(item.block,width);
    offsets.forEach((offset,i)=>coefficients[offset]=item.values[i]);
  }
  return {plan,blocks,coefficients,state};
}

function finishRaster(archive: Archive, output: Int32Array, blockCount: number,
                     state: Map<number,BlockState>, packetLimit: number): Decoded {
  const max=(1<<archive.header.depth)-1;
  let clipped=0;
  for(let i=0;i<output.length;i++) {
    if(!archive.mask[i]) {
      output[i]=0;
    } else if(output[i]<0 || output[i]>max) {
      clipped++;
      output[i]=Math.max(0,Math.min(max,output[i]));
    }
  }
  const {width,height,depth,regions}=archive.header;
  return {raster:{width,height,depth,regions,pixels:output,valid:archive.mask.slice()},
    clipped,packets:packetLimit,blockCount,activeBlocks:state.size,
    unfinishedBlocks:[...state.values()].filter(item=>item.last>0).length};
}

export function fromArchive(archive:Archive,packetLimit=archive.packets.length):Decoded {
  if(archive.header.mix) {
    return decodeMixedArchive(archive,packetLimit);
  }
  const {plan,blocks,coefficients,state}=readCoefficients(archive,packetLimit);
  const output=transform(coefficients,plan,true);
  return finishRaster(archive,output,blocks.length,state,packetLimit);
}

export function decode(bytes:Uint8Array,packetLimit?:number):Decoded {
  return fromArchive(unpack(bytes),packetLimit);
}
