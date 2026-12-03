// {{botName}}: the awegent Worker with this company's config.
import { GroupAgent, createWorker } from "@awegent/core";
import config from "../awegent.config.ts";

export { GroupAgent };
export default createWorker(config);
