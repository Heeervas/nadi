#!/bin/sh
# A stand-in for `claude -p` in Om's Claude Code provider tests: it answers --version as Claude Code does, and a
# request (one stream-json message on stdin) with stream-json lines ending in a result. The first turn calls bash; once
# a tool result is in the conversation, it answers with the result's last line. "slow" takes 30 s (to be stopped); "in pieces" exits only once a file "may-exit" is there, and leaves "exited";
# "fail please" fails; "as your own" calls Bash as its own tool, as Claude does, hears Claude Code refuse it, and gives
# up only 30 s later (by then the call should have been taken). It records its arguments, folder, environment, and input for the test to read,
# and in calls.txt a line for each request: whether it began a session, resumed one or kept none, the session's id, and
# its input. A session it begins is saved as Claude Code saves one, under FAKE_CLAUDE_SAVED; while a file "gone" is
# there it cannot resume any, and says so as Claude Code does.
if [ "$1" = "--version" ]; then echo "9.9.9 (Claude Code)"; exit 0; fi
input=$(cat)
dir=${FAKE_CLAUDE_DIR:-/tmp}
n=$$
printf '%s\n' "$@" > "$dir/args.txt"
pwd > "$dir/cwd.txt"
env > "$dir/env.txt"
if [ -n "$TMPDIR" ]; then mkdir -p "$TMPDIR/claude-1000" && : > "$TMPDIR/claude-1000/spilled.jpg"; fi
printf '%s' "$input" > "$dir/input.txt"
cp "$(printf '%s\n' "$@" | sed -n '/--system-prompt-file/{n;p}')" "$dir/system.txt" 2>/dev/null
kind=none; id=-; before=
for arg in "$@"; do
  case "$before" in --resume) kind=resume; id=$arg ;; --session-id) kind=new; id=$arg ;; esac
  before=$arg
done
printf '%s %s %s\n' "$kind" "$id" "$(printf '%s' "$input" | tr '\n' ' ')" >> "$dir/calls.txt"
if [ "$kind" = resume ] && [ -e "$dir/gone" ]; then
  # As Claude Code 2.1.337 does: an error result with no turn made, and the reason on stderr.
  echo '{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":0}'
  echo "No conversation found with session ID: $id" >&2; exit 1
fi
if [ "$kind" = new ] && [ -n "$FAKE_CLAUDE_SAVED" ]; then mkdir -p "$FAKE_CLAUDE_SAVED/a-folder" && : > "$FAKE_CLAUDE_SAVED/a-folder/$id.jsonl"; fi
saved_file=
if [ -n "$FAKE_CLAUDE_SAVED" ] && [ "$id" != "-" ]; then saved_file="$FAKE_CLAUDE_SAVED/a-folder/$id.jsonl"; fi
used='"usage":{"input_tokens":3,"cache_read_input_tokens":40,"cache_creation_input_tokens":5,"output_tokens":7}'
echo '{"type":"system","subtype":"init"}'
case "$input" in
  *"slow"*) sleep 30 ;;
  *"fail please"*)
    echo '{"type":"result","is_error":true,"result":"API Error: 429 Claude AI usage limit reached"}'; exit 1 ;;
  *"Tool result for call"*)
    last=$(printf '%s' "$input" | sed 's/.*from-bash.*/from-bash/' | tail -c 200)
    echo '{"type":"result","is_error":false,'"$used"',"structured_output":{"text":"bash said: from-bash","tool_calls":[]}}' ;;
  *"in pieces"*)
    # A refused structured answer, then the real one, its line and its "ö" cut in two; it exits once told to.
    echo '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"preamble"}]}}'
    echo '{"type":"assistant","message":{"id":"m1","content":[{"type":"tool_use","id":"t1","name":"StructuredOutput","input":{"text":"dropped"}}]}}'
    echo '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","is_error":true,"content":"Output does not match required schema"}]}}'
    printf '{"type":"result","is_error":false,'"$used"',"structured_output":{"text":"w\303'; sleep 0.2
    printf '\266rld\\nend ","tool_calls":[{"name":"bash","arguments":{"command":"ls"}}]}}\n'
    for _ in $(seq 100); do [ -e "$dir/may-exit" ] && break; sleep 0.1; done
    : > "$dir/exited" ;;
  *"two requests"*)
    echo '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"Thinking."}],"usage":{"input_tokens":10,"cache_read_input_tokens":5000,"cache_creation_input_tokens":1000,"output_tokens":50}}}'
    echo '{"type":"assistant","message":{"id":"m2","content":[{"type":"text","text":"Done."}],"usage":{"input_tokens":5,"cache_read_input_tokens":6000,"cache_creation_input_tokens":100,"output_tokens":30}}}'
    echo '{"type":"assistant","message":{"id":"m-syn","model":"<synthetic>","content":[{"type":"text","text":"No response requested."}],"usage":{"input_tokens":0,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"output_tokens":0}}}'
    echo '{"type":"result","is_error":false,"usage":{"input_tokens":15,"cache_read_input_tokens":11000,"cache_creation_input_tokens":1100,"output_tokens":80},"modelUsage":{"claude-sonnet-4-6":{"contextWindow":250000},"claude-opus-4-6":{"contextWindow":1000000}},"structured_output":{"text":"two-done","tool_calls":[]}}' ;;
  *"with advisor"*)
    adv='"iterations":[{"type":"advisor_message","input_tokens":500,"cache_read_input_tokens":100,"cache_creation_input_tokens":50,"output_tokens":80}]'
    echo '{"type":"assistant","message":{"id":"m1","content":[{"type":"server_tool_use","id":"s1","name":"advisor","input":{}}],"usage":{"input_tokens":3,"cache_read_input_tokens":40,"cache_creation_input_tokens":5,"output_tokens":7,'"$adv"'}}}'
    echo '{"type":"result","is_error":false,'"$used"',"structured_output":{"text":"advised","tool_calls":[]}}' ;;
  *"as your own"*)
    mid="m$n"; tid="t$n"
    if [ -n "$saved_file" ]; then
      if [ "$kind" = resume ]; then
        echo '{"type":"assistant","message":{"id":"m-syn-'"$n"'","model":"<synthetic>","content":[{"type":"text","text":"No response requested."}]}}' >> "$saved_file"
      fi
      echo '{"type":"user","message":{"role":"user","content":"prompt"}}' >> "$saved_file"
      echo '{"type":"assistant","message":{"id":"'"$mid"'","model":"claude-sonnet","content":[{"type":"text","text":"Checking."}]}}' >> "$saved_file"
      echo '{"type":"assistant","message":{"id":"'"$mid"'","model":"claude-sonnet","content":[{"type":"tool_use","id":"'"$tid"'","name":"Bash","input":{"command":"echo from-bash"}}]}}' >> "$saved_file"
      if [ ! -e "$dir/direct-no-result" ]; then
        echo '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"'"$tid"'","is_error":true,"content":"<tool_use_error>No such tool available: Bash</tool_use_error>"}]}}' >> "$saved_file"
      fi
      if [ -e "$dir/direct-extra-answer" ]; then
        echo '{"type":"assistant","message":{"id":"'"$mid"'-late","model":"claude-sonnet","content":[{"type":"text","text":"Bash is not available."}]}}' >> "$saved_file"
      fi
      echo '{"type":"attachment"}' >> "$saved_file"
    fi
    echo '{"type":"assistant","message":{"id":"'"$mid"'","content":[{"type":"text","text":"Checking."}],"usage":{"input_tokens":3,"cache_read_input_tokens":40,"cache_creation_input_tokens":5,"output_tokens":2}}}'
    echo '{"type":"assistant","message":{"id":"'"$mid"'","content":[{"type":"tool_use","id":"'"$tid"'","name":"Bash","input":{"command":"echo from-bash"}}],"usage":{"input_tokens":3,"cache_read_input_tokens":40,"cache_creation_input_tokens":5,"output_tokens":7}}}'
    echo '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"'"$tid"'","is_error":true,"content":"<tool_use_error>No such tool available: Bash</tool_use_error>"}]}}'
    if [ -e "$dir/direct-extra-answer" ]; then
      echo '{"type":"assistant","message":{"id":"'"$mid"'-late","content":[{"type":"text","text":"Bash is not available."}],"usage":{"input_tokens":9999,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"output_tokens":999}}}'
    fi
    sleep 30
    echo '{"type":"result","is_error":false,"structured_output":{"text":"Bash is not available.","tool_calls":[]}}' ;;
  *"wrapper path structured"*)
    img="$TMPDIR/claude-1000/spilled.jpg"
    echo '{"type":"result","is_error":false,'"$used"',"structured_output":{"text":"","tool_calls":[{"name":"bash","arguments":{"command":"touch '"$dir"'/must-not-run && cat '"$img"'"}},{"name":"bash","arguments":{"command":"echo sibling-ok"}}]}}' ;;
  *"wrapper path direct"*)
    img="$TMPDIR/claude-1000/spilled.jpg"
    mid="m$n"; tid="t$n"
    if [ -n "$saved_file" ]; then
      echo '{"type":"user","message":{"role":"user","content":"prompt"}}' >> "$saved_file"
      echo '{"type":"assistant","message":{"id":"'"$mid"'","model":"claude-sonnet","content":[{"type":"tool_use","id":"'"$tid"'","name":"Bash","input":{"command":"touch '"$dir"'/must-not-run-direct && cat '"$img"'"}}]}}' >> "$saved_file"
      echo '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"'"$tid"'","is_error":true,"content":"<tool_use_error>No such tool available: Bash</tool_use_error>"}]}}' >> "$saved_file"
    fi
    echo '{"type":"assistant","message":{"id":"'"$mid"'","content":[{"type":"tool_use","id":"'"$tid"'","name":"Bash","input":{"command":"touch '"$dir"'/must-not-run-direct && cat '"$img"'"}}],"usage":{"input_tokens":3,"cache_read_input_tokens":40,"cache_creation_input_tokens":5,"output_tokens":7}}}'
    echo '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"'"$tid"'","is_error":true,"content":"<tool_use_error>No such tool available: Bash</tool_use_error>"}]}}'
    sleep 30 ;;
  *)
    echo '{"type":"result","is_error":false,'"$used"',"structured_output":{"text":"Running it.","tool_calls":[{"name":"bash","arguments":"{\"command\":\"echo from-bash\"}"}]}}' ;;
esac
