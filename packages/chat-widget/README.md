# @easyhostnet/chat-widget

Adds your Marketing Agent chat assistant to a React, Next.js or other JavaScript app.
For an ordinary website you do not need this package: paste the script tag from the dashboard instead.

```bash
npm install @easyhostnet/chat-widget
```

React or Next.js (App Router or Pages):

```jsx
import { ChatWidget } from '@easyhostnet/chat-widget/react';

export default function Layout({ children }) {
  return (<>{children}<ChatWidget siteKey="pk_your_key" apiBase="https://agent.example.com" /></>);
}
```

Any other app:

```js
import { loadChatWidget, openChat } from '@easyhostnet/chat-widget';
await loadChatWidget({ siteKey: 'pk_your_key', apiBase: 'https://agent.example.com' });
openChat();
```

The site key is public. The address your app is served from must be in the site's allowed domains in the dashboard, or the chat will not appear. Native mobile apps send no web address, so switch on "allow apps without a web address" for that site.
