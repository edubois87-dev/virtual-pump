import { createHelius } from "helius-sdk";

const helius = createHelius({ apiKey: process.env.5a7e67f3-3f5f-4759-8524-739f8eec4391 });
const projectId = process.env.HELIUS_PROJECT_ID; vpump

const usage = await helius.admin.getProjectUsage(projectId);
console.log(JSON.stringify(usage, null, 2));