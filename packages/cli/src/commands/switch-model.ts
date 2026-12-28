import type { ModelSwitchInput, WindkeelApi } from "../client/api.js";
import { reportAck, type RemoteIo } from "./remote.js";

export async function switchModelCommand(api: WindkeelApi, io: RemoteIo, runId: string, models: ModelSwitchInput): Promise<number> {
  let note = "";
  const code = await reportAck(
    io,
    async () => {
      const ack = await api.switchModel(runId, models);
      note = ack.note;
      return ack;
    },
    `Switching to ${models.maker.model} on`,
  );
  if (code === 0) io.out(`${note}. \`windkeel show\` says which model the run is on.`);
  return code;
}
