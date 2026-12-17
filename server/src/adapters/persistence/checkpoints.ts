import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Checkpoint, CheckpointStore } from "../../application/checkpoint.ts";

const digest = (s:string) => createHash("sha256").update(s).digest("hex");

/** 单进程写入。校验和用于检测损坏，临时文件与目标文件位于同一目录。 */
export class FileCheckpoints implements CheckpointStore {
  private readonly dir: string;
  constructor(dataDir:string) {
    this.dir = resolve(dataDir,"checkpoints");
    mkdirSync(this.dir,{recursive:true});
  }
  private path(id:string) { return resolve(this.dir,digest(id)+".json"); }

  load(id:string): Checkpoint | undefined {
    const file = this.path(id);
    if (!existsSync(file)) return;
    try {
      const {state,checksum} = JSON.parse(readFileSync(file,"utf8"));
      if (!state || digest(JSON.stringify(state)) !== checksum) throw Error();
      return state;
    } catch {
      throw Error("检查点损坏，已停止自动恢复");
    }
  }

  save(id:string,state:Checkpoint) {
    const file = this.path(id);
    const checksum = digest(JSON.stringify(state));
    writeFileSync(file+".tmp",JSON.stringify({state,checksum}),{flush:true,mode:0o600});
    renameSync(file+".tmp",file);
  }

  clear(id:string) {
    const file = this.path(id);
    for (const path of [file,file+".tmp"]) if (existsSync(path)) rmSync(path,{force:true});
  }
}
