import type fetch from 'node-fetch';

type Send = (url: string, init: fetch.RequestInit, fallback?: boolean) => Promise<fetch.Response>;

function inputItems(message: any): any[] {
  if (message.role === 'tool') {
    return [{ type: 'function_call_output', call_id: message.tool_call_id, output: message.content }];
  }
  if (message.tool_calls) return message.tool_calls.map((call: any) => ({
    type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments
  }));
  const content = Array.isArray(message.content) ? message.content.map((part: any) =>
    part.type === 'image_url' ? { type: 'input_image', image_url: part.image_url.url, detail: part.image_url.detail }
      : { type: 'input_text', text: part.text }) : message.content;
  return [{ role: message.role, content }];
}

function chatResult(result: any) {
  const usage = { prompt_tokens: result.usage?.input_tokens, completion_tokens: result.usage?.output_tokens };
  const invalid = { usage, choices: [] };
  if (result.status === 'incomplete' && result.incomplete_details?.reason === 'max_output_tokens') {
    return { usage, choices: [{ finish_reason: 'length' }] };
  }
  if (result.status !== 'completed' || !Array.isArray(result.output)) return invalid;
  const outputs = result.output.filter((item: any) => item?.type !== 'reasoning');
  if (outputs.length !== 1) return invalid;
  const item = outputs[0];
  if (item?.type === 'function_call') {
    const call = { type: 'function', id: item.call_id, function: { name: item.name, arguments: item.arguments } };
    return { usage, choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [call] } }] };
  }
  if (item?.type !== 'message' || item.role !== 'assistant' || item.content?.length !== 1 ||
      item.content[0]?.type !== 'output_text') return invalid;
  return { usage, choices: [{ finish_reason: 'stop', message: { content: item.content[0].text } }] };
}

// Only the official attempt uses Responses. Keep the original Chat request intact for fallback.
export function qqToolResponses(send: Send): Send {
  return async (url, init, fallback) => {
    if (fallback !== undefined || url !== 'https://api.openai.com/v1/chat/completions' || typeof init.body !== 'string') {
      return send(url, init, fallback);
    }
    const chat = JSON.parse(init.body);
    if (!chat.tools?.length && !chat.messages.some((message: any) => message.role === 'tool')) return send(url, init);
    const body = JSON.stringify({
      model: chat.model, store: false, input: chat.messages.flatMap(inputItems),
      max_output_tokens: chat.max_completion_tokens,
      tools: chat.tools?.map((tool: any) => ({ type: tool.type, ...tool.function })),
      tool_choice: chat.tool_choice, parallel_tool_calls: chat.parallel_tool_calls,
      text: chat.response_format && { format: { type: 'json_schema', ...chat.response_format.json_schema } }
    });
    const response = await send('https://api.openai.com/v1/responses', { ...init, body });
    if (response.ok) {
      const decode = response.json.bind(response);
      response.json = async () => chatResult(await decode());
    }
    return response;
  };
}
