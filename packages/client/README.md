# @easyhostnet/agent-client

Server-side client for the Marketing Agent API. Do not use it in a browser: the API key is a secret.

```js
import { createClient } from '@easyhostnet/agent-client';
const agent = createClient({ apiKey: process.env.AGENT_API_KEY, baseUrl: 'https://agent.example.com' });
const { sites } = await agent.chat.sites();
const { leads } = await agent.chat.leads({ status: 'new' });
```

Failed calls throw `AgentApiError` with `status` and `body`.
