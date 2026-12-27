# Load it into your terminal, in the folder of the repository:  source qa/helpers.sh
# Local system only. The passwords are the ones from the README for local use.
export API=http://localhost:8000/api/admin URL=http://localhost:8000/v1/chat/completions
login() { curl -s -c "/tmp/tomato-$1" -X POST $API/login -H 'content-type: application/json' -d "{\"email\":\"$1@tomato.test\",\"password\":\"$1-local-only\"}" | jq -r '.user.role // .error.message'; }
# api <admin|editor|viewer> <GET|POST|...> <path> [-d '{...}']
api() { local who=$1 method=$2 route=$3; shift 3; curl -s -b "/tmp/tomato-$who" -X "$method" "$API$route" -H 'content-type: application/json' "$@"; }
# ask [-H 'header: x'] -d '{...}'   with the key in $KEY
ask() { curl -s -i $URL -H "authorization: Bearer $KEY" -H 'content-type: application/json' "$@"; echo; }
# say <model> <text> [header ...]   only what matters of the answer, on one line
say() { local model=$1 text=$2; shift 2; local h=(); for x in "$@"; do h+=(-H "$x"); done
  jq -n --arg m "$model" --arg t "$text" '{model:$m,max_tokens:300,messages:[{role:"user",content:$t}]}' | curl -s -D /tmp/tomato-h -m 90 $URL -H "authorization: Bearer $KEY" -H 'content-type: application/json' "${h[@]}" -d @- | jq -r '(.model // "-") + "  " + ((.choices[0].message.content // .error.message // "") | gsub("\n";" ") | .[0:110])' | tr '\n' ' '
  tr -d '\r' < /tmp/tomato-h | awk -F': ' 'NR==1{split($0,a," ");s=a[2]} tolower($1)=="x-tomato-cache"{c=$2} tolower($1)=="x-tomato-fallback"{f=$2} tolower($1)=="x-tomato-trace-id"{t=$2} END{printf " [%s cache=%s fallback=%s %s]\n",s,c,f,t}'; }
# team <name> <policy> <rupees a month>   makes a team and prints: id key
team() { api admin POST /teams -d "{\"name\":\"$1\",\"rpm\":60,\"routing\":{\"default\":\"$2\",\"routes\":{}},\"budgets\":[{\"period\":\"monthly\",\"limit_inr\":$3,\"limit_tokens\":null}]}" | jq -r 'if .error then "error: "+.error.message else .team.id+" "+.api_key end'; }
for who in admin editor viewer; do printf '%s signed in: ' $who; login $who; done
