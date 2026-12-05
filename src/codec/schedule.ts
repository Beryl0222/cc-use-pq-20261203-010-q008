
import { integer, guard, type Raster } from '../raster.js';
import { layout, transform } from '../transform/lifting.js';
import { cursors, partition, summarize, topBit, type Block, type BlockSummary } from '../transform/blocks.js';
import { fillValues } from '../raster.js';
import { Bytes } from './bits.js';
import { maxArchiveBytes, maxPackets, prefix, readProfile, wire, type Profile } from './archive.js';
import { encodePlane, maxPlane } from './planes.js';
import { PriorityQueue } from './queue.js';

interface Pending {
  block:Block;
  guide:BlockSummary;
  values:Int32Array;
  plane:number;
  bytes:Uint8Array;
  gain:number;
  rank:number;
}

export interface PacketReceipt {
  block:number;
  plane:number;
  end:number;
  bytes:number;
  gain:number;
}

function makePending(block:Block,guide:BlockSummary,values:Int32Array,plane:number):Pending {
  const encoded=encodePlane(values,plane);
  const bytes=wire({block:block.id,plane,data:encoded.data});
  // A zero plane still unlocks the next plane. A small floor prevents it
  // being stranded indefinitely behind unrelated low-weight refinements.
  const gain=encoded.distortionDrop;
  const rank=(gain||2**(plane-4))*guide.multiplier*(block.band.orientation==='LL'?4:1)/bytes.length;
  return {block,guide,values,plane,bytes,gain,rank};
}

function startup(block:Block,coefficients:Int32Array,raster:Raster):Pending|null {
  const guide=summarize(block,raster.width,coefficients,raster.regions);
  const plane=topBit(guide.peak);
  guard(plane<=maxPlane,'变换系数超出封装支持的位宽');
  if(plane<0) {
    return null;
  }
  const values=Int32Array.from(cursors(block,raster.width),i=>coefficients[i]);
  return makePending(block,guide,values,plane);
}

export interface Encoded {
  bytes:Uint8Array;
  headerBytes:number;
  packetCount:number;
  untouched:number;
  pending:number;
  full:boolean;
  receipts:PacketReceipt[];
}

export function encode(raster:Raster,configuration:Profile,budget=maxArchiveBytes,record=false):Encoded {
  const profile=readProfile(configuration);
  integer(budget,1,maxArchiveBytes,'budget');
  const begin=prefix(raster,profile);
  guard(begin.length<=budget,'字节额度无法容纳有效像素和配置');
  const plan=layout(raster.width,raster.height,profile.levels);
  const values=transform(fillValues(raster),plan);
  const blocks=partition(plan,profile.block);
  const writer=new Bytes();
  writer.append(begin);
  const queue=new PriorityQueue<Pending>();
  let nonzero=0;
  for(const block of blocks) {
    const item=startup(block,values,raster);
    if(item) {
      nonzero++;
      queue.add(item);
    }
  }
  let pending=0;
  let packetCount=0;
  const touched=new Set<number>();
  const receipts:PacketReceipt[]=[];
  for(let item=queue.next();item;item=queue.next()) {
    if(writer.length+item.bytes.length>budget || packetCount===maxPackets) {
      pending++;
      continue;
    }
    writer.append(item.bytes);
    packetCount++;
    touched.add(item.block.id);
    if(record) {
      receipts.push({block:item.block.id,plane:item.plane,end:writer.length,bytes:item.bytes.length,gain:item.gain});
    }
    if(item.plane>0) {
      queue.add(makePending(item.block,item.guide,item.values,item.plane-1));
    }
  }
  return {bytes:writer.join(),headerBytes:begin.length,packetCount,untouched:nonzero-touched.size,pending,full:pending===0,receipts};
}
