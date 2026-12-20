script_name = "Voxify Transcribe"
script_description = "Transcribe or translate selected lines via Voxify Cloudflare Workers AI"
script_author = "Voxify"
script_version = "1.0.0"

local IS_WINDOWS = package.config:sub(1, 1) == "\\"
local SEP = IS_WINDOWS and "\\" or "/"
local CONFIG_FILENAME = "voxify_workers.json"

local MODE_PER_LINE = "Per selected line"
local MODE_SPAN = "Span / Auto-segment"

local TASK_TRANSCRIBE = "Transcribe"
local TASK_TRANSLATE = "Translate (to English)"

local LANGUAGE_OPTIONS = {
  "Auto-detect",
  "Japanese (ja)",
  "English (en)",
  "Arabic (ar)",
  "French (fr)",
  "Spanish (es)",
  "Korean (ko)",
  "Chinese (zh)",
}

local LANGUAGE_CODES = {
  ["Auto-detect"] = "auto",
  ["Japanese (ja)"] = "ja",
  ["English (en)"] = "en",
  ["Arabic (ar)"] = "ar",
  ["French (fr)"] = "fr",
  ["Spanish (es)"] = "es",
  ["Korean (ko)"] = "ko",
  ["Chinese (zh)"] = "zh",
}

local DEFAULT_CONFIG = {
  mode = MODE_PER_LINE,
  task = TASK_TRANSCRIBE,
  language = "Auto-detect",
  initial_prompt = "",
  api_url = "http://127.0.0.1:8787/api/transcribe",
  access_token = "",
  py_script_path = "",
  ffmpeg_path = "",
  python_bin = "",
}

-- ============================================================
-- Pure Lua 5.1 / LuaJIT JSON Encoder & Decoder
-- ============================================================

local function codepoint_to_utf8(cp)
  if cp <= 0x7F then
    return string.char(cp)
  elseif cp <= 0x7FF then
    return string.char(
      0xC0 + math.floor(cp / 0x40),
      0x80 + (cp % 0x40)
    )
  elseif cp <= 0xFFFF then
    return string.char(
      0xE0 + math.floor(cp / 0x1000),
      0x80 + (math.floor(cp / 0x40) % 0x40),
      0x80 + (cp % 0x40)
    )
  elseif cp <= 0x10FFFF then
    return string.char(
      0xF0 + math.floor(cp / 0x40000),
      0x80 + (math.floor(cp / 0x1000) % 0x40),
      0x80 + (math.floor(cp / 0x40) % 0x40),
      0x80 + (cp % 0x40)
    )
  end
  return ""
end

local function json_escape_str(s)
  s = tostring(s)
  s = s:gsub("\\", "\\\\")
  s = s:gsub('"', '\\"')
  s = s:gsub("\b", "\\b")
  s = s:gsub("\f", "\\f")
  s = s:gsub("\n", "\\n")
  s = s:gsub("\r", "\\r")
  s = s:gsub("\t", "\\t")
  s = s:gsub("[%z\1-\31]", function(c)
    return string.format("\\u%04x", string.byte(c))
  end)
  return '"' .. s .. '"'
end

local function is_json_array(t)
  local max_idx = 0
  local count = 0
  for k, _ in pairs(t) do
    if type(k) ~= "number" or k < 1 or math.floor(k) ~= k then
      return false
    end
    if k > max_idx then
      max_idx = k
    end
    count = count + 1
  end
  return count > 0 and max_idx == count
end

local function json_encode(val)
  local tv = type(val)
  if val == nil then
    return "null"
  elseif tv == "boolean" then
    return val and "true" or "false"
  elseif tv == "number" then
    if val ~= val or val == math.huge or val == -math.huge then
      return "null"
    end
    return tostring(val)
  elseif tv == "string" then
    return json_escape_str(val)
  elseif tv == "table" then
    if is_json_array(val) then
      local items = {}
      for i = 1, #val do
        items[i] = json_encode(val[i])
      end
      return "[" .. table.concat(items, ",") .. "]"
    else
      local keys = {}
      for k in pairs(val) do
        table.insert(keys, tostring(k))
      end
      table.sort(keys)
      local pairs_out = {}
      for i = 1, #keys do
        local k = keys[i]
        local v = val[k]
        if v == nil then
          v = val[tonumber(k)]
        end
        pairs_out[i] = json_escape_str(k) .. ":" .. json_encode(v)
      end
      return "{" .. table.concat(pairs_out, ",") .. "}"
    end
  end
  error("json_encode: unsupported type " .. tv)
end

local function json_decode(str)
  if type(str) ~= "string" then
    return nil, "Expected JSON string"
  end
  local pos = 1
  local len = #str

  local function skip_ws()
    while pos <= len do
      local b = string.byte(str, pos)
      if b == 32 or b == 9 or b == 10 or b == 13 then
        pos = pos + 1
      else
        break
      end
    end
  end

  local parse_value

  local function parse_string()
    pos = pos + 1 -- skip opening quote
    local out = {}
    while pos <= len do
      local c = string.sub(str, pos, pos)
      if c == '"' then
        pos = pos + 1
        return table.concat(out)
      elseif c == "\\" then
        pos = pos + 1
        if pos > len then
          return nil, "Unterminated escape sequence"
        end
        local esc = string.sub(str, pos, pos)
        if esc == '"' or esc == "\\" or esc == "/" then
          table.insert(out, esc)
          pos = pos + 1
        elseif esc == "b" then
          table.insert(out, "\b")
          pos = pos + 1
        elseif esc == "f" then
          table.insert(out, "\f")
          pos = pos + 1
        elseif esc == "n" then
          table.insert(out, "\n")
          pos = pos + 1
        elseif esc == "r" then
          table.insert(out, "\r")
          pos = pos + 1
        elseif esc == "t" then
          table.insert(out, "\t")
          pos = pos + 1
        elseif esc == "u" then
          local hex = string.sub(str, pos + 1, pos + 4)
          local code = tonumber(hex, 16)
          if #hex ~= 4 or not code then
            return nil, "Invalid \\u escape at pos " .. pos
          end
          pos = pos + 5
          if code >= 0xD800 and code <= 0xDBFF and string.sub(str, pos, pos + 1) == "\\u" then
            local hex2 = string.sub(str, pos + 2, pos + 5)
            local low = tonumber(hex2, 16)
            if #hex2 == 4 and low and low >= 0xDC00 and low <= 0xDFFF then
              code = 0x10000 + ((code - 0xD800) * 0x400) + (low - 0xDC00)
              pos = pos + 6
            end
          end
          table.insert(out, codepoint_to_utf8(code))
        else
          return nil, "Invalid escape char '\\" .. esc .. "'"
        end
      else
        table.insert(out, c)
        pos = pos + 1
      end
    end
    return nil, "Unterminated string"
  end

  local function parse_number()
    local start_pos = pos
    local sub = string.sub(str, pos)
    local num_str = string.match(sub, "^-?%d+%.?%d*[eE]?[+-]?%d*")
    if not num_str or num_str == "" then
      return nil, "Invalid number at pos " .. start_pos
    end
    local num = tonumber(num_str)
    if not num then
      return nil, "Invalid number '" .. num_str .. "'"
    end
    pos = pos + #num_str
    return num
  end

  local function parse_array()
    pos = pos + 1 -- skip '['
    local arr = {}
    skip_ws()
    if pos <= len and string.sub(str, pos, pos) == "]" then
      pos = pos + 1
      return arr
    end
    while pos <= len do
      local val, err = parse_value()
      if err then
        return nil, err
      end
      table.insert(arr, val)
      skip_ws()
      if pos > len then
        return nil, "Unterminated array"
      end
      local ch = string.sub(str, pos, pos)
      if ch == "]" then
        pos = pos + 1
        return arr
      elseif ch == "," then
        pos = pos + 1
      else
        return nil, "Expected ',' or ']' at pos " .. pos
      end
    end
    return nil, "Unterminated array"
  end

  local function parse_object()
    pos = pos + 1 -- skip '{'
    local obj = {}
    skip_ws()
    if pos <= len and string.sub(str, pos, pos) == "}" then
      pos = pos + 1
      return obj
    end
    while pos <= len do
      skip_ws()
      if string.sub(str, pos, pos) ~= '"' then
        return nil, "Expected object key string at pos " .. pos
      end
      local key, kerr = parse_string()
      if kerr then
        return nil, kerr
      end
      skip_ws()
      if string.sub(str, pos, pos) ~= ":" then
        return nil, "Expected ':' at pos " .. pos
      end
      pos = pos + 1
      local val, verr = parse_value()
      if verr then
        return nil, verr
      end
      obj[key] = val
      skip_ws()
      if pos > len then
        return nil, "Unterminated object"
      end
      local ch = string.sub(str, pos, pos)
      if ch == "}" then
        pos = pos + 1
        return obj
      elseif ch == "," then
        pos = pos + 1
      else
        return nil, "Expected ',' or '}' at pos " .. pos
      end
    end
    return nil, "Unterminated object"
  end

  parse_value = function()
    skip_ws()
    if pos > len then
      return nil, "Unexpected end of JSON"
    end
    local ch = string.sub(str, pos, pos)
    if ch == '"' then
      return parse_string()
    elseif ch == "{" then
      return parse_object()
    elseif ch == "[" then
      return parse_array()
    elseif ch == "t" and string.sub(str, pos, pos + 3) == "true" then
      pos = pos + 4
      return true
    elseif ch == "f" and string.sub(str, pos, pos + 4) == "false" then
      pos = pos + 5
      return false
    elseif ch == "n" and string.sub(str, pos, pos + 3) == "null" then
      pos = pos + 4
      return nil
    elseif ch == "-" or (ch >= "0" and ch <= "9") then
      return parse_number()
    end
    return nil, "Unexpected character '" .. ch .. "' at pos " .. pos
  end

  local result, err = parse_value()
  if err then
    return nil, err
  end
  skip_ws()
  if pos <= len then
    return nil, "Trailing characters after JSON at pos " .. pos
  end
  return result
end

-- ============================================================
-- Filesystem, Shell & Config Helpers
-- ============================================================

local function trim(s)
  if type(s) ~= "string" then
    return ""
  end
  return (s:gsub("^%s+", ""):gsub("%s+$", ""))
end

local function file_exists(path)
  if not path or path == "" then
    return false
  end
  local f = io.open(path, "rb")
  if f then
    f:close()
    return true
  end
  return false
end

local function read_file(path)
  local f, err = io.open(path, "rb")
  if not f then
    return nil, err
  end
  local content = f:read("*a")
  f:close()
  return content
end

local function write_file(path, content)
  local f, err = io.open(path, "wb")
  if not f then
    return false, err
  end
  f:write(content)
  f:close()
  return true
end

local function shell_quote(arg)
  arg = tostring(arg)
  if IS_WINDOWS then
    return '"' .. arg:gsub('"', '\\"') .. '"'
  end
  return "'" .. arg:gsub("'", "'\\''") .. "'"
end

local function exec_ok(cmd)
  local res = os.execute(cmd)
  -- Lua 5.1 returns numeric exit status (0 = success); Lua 5.2+ returns boolean true
  return res == 0 or res == true
end

local function ensure_dir(dir)
  if not dir or dir == "" then
    return
  end
  if IS_WINDOWS then
    local q = '"' .. dir:gsub('"', "") .. '"'
    os.execute('cmd /c if not exist ' .. q .. ' mkdir ' .. q .. ' 2>nul')
  else
    os.execute("mkdir -p " .. shell_quote(dir) .. " 2>/dev/null")
  end
end

local function get_script_dir()
  local info = debug.getinfo(1, "S")
  local src = info and info.source or ""
  if src:sub(1, 1) == "@" then
    src = src:sub(2)
  end
  local dir = src:match("^(.*)[/\\][^/\\]+$")
  if dir and dir ~= "" then
    return dir
  end
  return "."
end

local function get_parent_dir(path)
  if type(path) ~= "string" or path == "" then
    return ""
  end
  local cleaned = path:gsub("[/\\]+$", "")
  local dir = cleaned:match("^(.*)[/\\][^/\\]+$")
  if dir and dir ~= "" then
    if IS_WINDOWS and dir:match("^%a:$") then
      return dir .. "\\"
    end
    return dir
  end
  if not IS_WINDOWS and cleaned:sub(1, 1) == "/" then
    return "/"
  end
  return ""
end

local function get_config_dir()
  if IS_WINDOWS then
    local base = os.getenv("APPDATA")
    if (not base or base == "") and aegisub and aegisub.decode_path then
      base = aegisub.decode_path("?user")
    end
    base = base or ""
    base = base:gsub("[/\\]+$", "")
    return base .. "\\aegisub\\config"
  end
  local xdg = os.getenv("XDG_CONFIG_HOME")
  if xdg and xdg ~= "" then
    xdg = xdg:gsub("/+$", "")
    return xdg .. "/aegisub/config"
  end
  local home = os.getenv("HOME") or ""
  home = home:gsub("/+$", "")
  return home .. "/.config/aegisub/config"
end

local function get_config_path()
  return get_config_dir() .. SEP .. CONFIG_FILENAME
end

local function is_python_script(path)
  return type(path) == "string" and path:lower():match("%.py$") ~= nil
end

local function suggest_py_script_path(base_dir)
  local dir = (base_dir and base_dir ~= "") and base_dir or get_script_dir()
  local bin_name = IS_WINDOWS and "voxify_cli.exe" or "voxify_cli"
  local bin_candidate = dir .. SEP .. bin_name
  if file_exists(bin_candidate) then
    return bin_candidate
  end
  local py_candidate = dir .. SEP .. "voxify_cli.py"
  if file_exists(py_candidate) then
    return py_candidate
  end
  return ""
end

local function suggest_ffmpeg_path()
  local exe = IS_WINDOWS and "ffmpeg.exe" or "ffmpeg"
  local bundled = get_config_dir() .. SEP .. "bin" .. SEP .. exe
  if file_exists(bundled) then
    return bundled
  end
  return "ffmpeg"
end

local function copy_defaults()
  local out = {}
  for k, v in pairs(DEFAULT_CONFIG) do
    out[k] = v
  end
  return out
end

local function load_raw_config_doc(path)
  local cfg_path = path or get_config_path()
  local content = read_file(cfg_path)
  if not content or trim(content) == "" then
    return {}
  end
  local parsed = json_decode(content)
  if type(parsed) == "table" then
    return parsed
  end
  return {}
end

local function load_config(path)
  local cfg = copy_defaults()
  local doc = load_raw_config_doc(path)
  local section = type(doc.voxify) == "table" and doc.voxify or doc

  for k, default_val in pairs(DEFAULT_CONFIG) do
    if type(section[k]) == type(default_val) then
      cfg[k] = section[k]
    end
  end

  -- Support fallback top-level ffmpeg_path if written outside voxify key
  if cfg.ffmpeg_path == "" and type(doc.ffmpeg_path) == "string" and doc.ffmpeg_path ~= "" then
    cfg.ffmpeg_path = doc.ffmpeg_path
  end

  if cfg.py_script_path == "" then
    cfg.py_script_path = suggest_py_script_path()
  end
  if cfg.ffmpeg_path == "" then
    cfg.ffmpeg_path = suggest_ffmpeg_path()
  end
  if not LANGUAGE_CODES[cfg.language] then
    cfg.language = "Auto-detect"
  end
  if cfg.mode ~= MODE_PER_LINE and cfg.mode ~= MODE_SPAN then
    cfg.mode = MODE_PER_LINE
  end
  if cfg.task ~= TASK_TRANSCRIBE and cfg.task ~= TASK_TRANSLATE then
    cfg.task = TASK_TRANSCRIBE
  end

  return cfg
end

local function save_config(cfg, path)
  local cfg_path = path or get_config_path()
  local dir = cfg_path:match("^(.*)[/\\][^/\\]+$")
  if dir and dir ~= "" then
    ensure_dir(dir)
  end

  local doc = load_raw_config_doc(cfg_path)
  local voxify_section = type(doc.voxify) == "table" and doc.voxify or {}
  for k in pairs(DEFAULT_CONFIG) do
    voxify_section[k] = cfg[k]
  end
  doc.voxify = voxify_section

  local encoded = json_encode(doc) .. "\n"
  return write_file(cfg_path, encoded)
end

local function resolve_python_bin(cfg)
  if cfg and trim(cfg.python_bin) ~= "" then
    return trim(cfg.python_bin)
  end
  if IS_WINDOWS then
    return "python"
  end
  return "python3"
end

local function build_helper_command(cfg, args)
  local parts = {}
  if is_python_script(cfg.py_script_path) then
    table.insert(parts, shell_quote(resolve_python_bin(cfg)))
  end
  table.insert(parts, shell_quote(cfg.py_script_path))
  for i = 1, #args do
    table.insert(parts, args[i])
  end
  local inner = table.concat(parts, " ")
  return IS_WINDOWS and ('"' .. inner .. '"') or inner
end

local function run_python_helper(cfg, args)
  return exec_ok(build_helper_command(cfg, args))
end

local function temp_file_path(suffix)
  local name = os.tmpname()
  pcall(os.remove, name)
  if IS_WINDOWS and name:sub(1, 1) == "\\" then
    local tmpdir = os.getenv("TEMP") or os.getenv("TMP") or ""
    if tmpdir ~= "" then
      name = tmpdir:gsub("[/\\]+$", "") .. name
    end
  end
  return name .. (suffix or ".json")
end

-- ============================================================
-- Audio Path Resolution
-- ============================================================

local function is_absolute_path(p)
  if p:match("^[/\\]") then
    return true
  end
  if p:match("^%a:[/\\]") then
    return true
  end
  return false
end

local function is_dummy_path(p)
  return type(p) == "string" and p:sub(1, 6) == "?dummy"
end

local function resolve_path_against_script(p)
  if aegisub and aegisub.decode_path then
    if p:sub(1, 1) == "?" then
      p = aegisub.decode_path(p)
    end
  end
  if not is_absolute_path(p) and aegisub and aegisub.decode_path then
    local script_dir = aegisub.decode_path("?script")
    if script_dir and script_dir ~= "" and script_dir ~= "?script" then
      script_dir = script_dir:gsub("[/\\]+$", "")
      p = script_dir .. SEP .. p
    end
  end
  return p
end

local function resolve_loaded_audio(subtitles)
  local audio_file = nil
  local video_file = nil

  if aegisub and aegisub.project_properties then
    local ok, props = pcall(aegisub.project_properties)
    if ok and type(props) == "table" then
      audio_file = props.audio_file
      video_file = props.video_file
    end
  end

  if (not audio_file or audio_file == "") and subtitles then
    for i = 1, #subtitles do
      local line = subtitles[i]
      if line and line.class == "info" and (line.section == "Aegisub Project Garbage" or line.section == nil) then
        if line.key == "Audio File" and (not audio_file or audio_file == "") then
          audio_file = line.value
        elseif line.key == "Video File" and (not video_file or video_file == "") then
          video_file = line.value
        end
      end
    end
  end

  audio_file = trim(audio_file or "")
  video_file = trim(video_file or "")

  if audio_file == "" or is_dummy_path(audio_file) then
    return nil, "No audio track is loaded in Aegisub. Please open an audio or video file first."
  end

  if audio_file == "?video" then
    if video_file == "" or is_dummy_path(video_file) then
      return nil, "Audio is set to '?video' but no video file is loaded in Aegisub."
    end
    audio_file = video_file
  end

  return resolve_path_against_script(audio_file), nil
end

-- ============================================================
-- Non-Destructive Result Appending
-- ============================================================

local function clone_line(src)
  local copy = {}
  for k, v in pairs(src) do
    copy[k] = v
  end
  return copy
end

local function apply_transcription_results(subtitles, selected_lines, result)
  local new_selection = {}
  local mode = result and result.mode or "per_line"

  if mode == "per_line" then
    local items = result and result.items or {}
    table.sort(items, function(a, b)
      return (tonumber(a.source_index) or 0) < (tonumber(b.source_index) or 0)
    end)

    local inserted_count = 0
    for i = 1, #items do
      local item = items[i]
      local text = trim(item.text or "")
      local src_idx = tonumber(item.source_index)
      if text ~= "" and src_idx and subtitles[src_idx + inserted_count] then
        local actual_src_idx = src_idx + inserted_count
        local copy = clone_line(subtitles[actual_src_idx])
        copy.text = text
        local insert_at = actual_src_idx + 1
        subtitles.insert(insert_at, copy)
        inserted_count = inserted_count + 1
        table.insert(new_selection, insert_at)
      end
    end
    return new_selection
  end

  -- Span / Auto-segment mode: append Whisper-timed lines right after the last selected line
  local segments = result and result.segments or {}
  if #segments == 0 or #selected_lines == 0 then
    return new_selection
  end

  local first_sel_idx = selected_lines[1]
  local max_sel_idx = selected_lines[1]
  for i = 2, #selected_lines do
    if selected_lines[i] < first_sel_idx then
      first_sel_idx = selected_lines[i]
    end
    if selected_lines[i] > max_sel_idx then
      max_sel_idx = selected_lines[i]
    end
  end

  local template = subtitles[first_sel_idx]
  local insert_pos = max_sel_idx + 1

  for i = 1, #segments do
    local seg = segments[i]
    local text = trim(seg.text or "")
    if text ~= "" then
      local copy = clone_line(template)
      copy.start_time = math.max(0, math.floor((tonumber(seg.start_ms) or 0) + 0.5))
      copy.end_time = math.max(copy.start_time, math.floor((tonumber(seg.end_ms) or 0) + 0.5))
      copy.text = text
      subtitles.insert(insert_pos, copy)
      table.insert(new_selection, insert_pos)
      insert_pos = insert_pos + 1
    end
  end

  return new_selection
end

-- ============================================================
-- Dialog UI & Main Macro Entrypoint
-- ============================================================

local INPUT_WIDTH = 40

local function build_dialog(cfg)
  return {
    { class = "label", x = 0, y = 0, width = 1, height = 1, label = "Mode:" },
    {
      class = "dropdown",
      name = "mode",
      x = 1,
      y = 0,
      width = INPUT_WIDTH,
      height = 1,
      items = { MODE_PER_LINE, MODE_SPAN },
      value = cfg.mode,
    },

    { class = "label", x = 0, y = 1, width = 1, height = 1, label = "Action:" },
    {
      class = "dropdown",
      name = "task",
      x = 1,
      y = 1,
      width = INPUT_WIDTH,
      height = 1,
      items = { TASK_TRANSCRIBE, TASK_TRANSLATE },
      value = cfg.task,
    },

    { class = "label", x = 0, y = 2, width = 1, height = 1, label = "Language:" },
    {
      class = "dropdown",
      name = "language",
      x = 1,
      y = 2,
      width = INPUT_WIDTH,
      height = 1,
      items = LANGUAGE_OPTIONS,
      value = cfg.language,
    },

    { class = "label", x = 0, y = 3, width = 1, height = 1, label = "Initial Prompt (optional):" },
    {
      class = "textbox",
      name = "initial_prompt",
      x = 1,
      y = 3,
      width = INPUT_WIDTH,
      height = 2,
      text = cfg.initial_prompt,
      hint = "Optional anime character names, terms, or context (newlines flattened to spaces)",
    },

    { class = "label", x = 0, y = 5, width = 1, height = 1, label = "Worker API URL:" },
    {
      class = "edit",
      name = "api_url",
      x = 1,
      y = 5,
      width = INPUT_WIDTH,
      height = 1,
      text = cfg.api_url,
    },

    { class = "label", x = 0, y = 6, width = 1, height = 1, label = "Access Token (optional):" },
    {
      class = "edit",
      name = "access_token",
      x = 1,
      y = 6,
      width = INPUT_WIDTH,
      height = 1,
      text = cfg.access_token,
    },

    { class = "label", x = 0, y = 7, width = 1, height = 1, label = "Helper Path (.exe / bin / .py):" },
    {
      class = "edit",
      name = "py_script_path",
      x = 1,
      y = 7,
      width = INPUT_WIDTH,
      height = 1,
      text = cfg.py_script_path,
      hint = "Path to voxify_cli.exe, voxify_cli, or voxify_cli.py (or click Browse Helper)",
    },

    { class = "label", x = 0, y = 8, width = 1, height = 1, label = "FFmpeg Path:" },
    {
      class = "edit",
      name = "ffmpeg_path",
      x = 1,
      y = 8,
      width = INPUT_WIDTH,
      height = 1,
      text = cfg.ffmpeg_path,
      hint = "Path to ffmpeg executable (or click Browse FFmpeg / ffmpeg doesn't exist)",
    },
  }
end

local function show_message(title, msg)
  aegisub.dialog.display(
    {
      { class = "label", x = 0, y = 0, width = 1, height = 1, label = title },
      { class = "label", x = 0, y = 1, width = 1, height = 1, label = msg },
    },
    { "OK" },
    { ok = "OK", cancel = "OK" }
  )
end

local function apply_dialog_values(cfg, res)
  cfg.mode = res.mode or cfg.mode
  cfg.task = res.task or cfg.task
  cfg.language = res.language or cfg.language
  cfg.initial_prompt = trim((res.initial_prompt or ""):gsub("[\r\n]+", " "))
  cfg.api_url = trim(res.api_url or "")
  cfg.access_token = trim(res.access_token or "")
  cfg.py_script_path = trim(res.py_script_path or "")
  cfg.ffmpeg_path = trim(res.ffmpeg_path or "")
end

local function handle_browse_helper(cfg, cfg_path)
  if not (aegisub and aegisub.dialog and aegisub.dialog.open) then
    show_message(
      "Voxify",
      "File selector is not supported by this version of Aegisub. Please paste the path manually."
    )
    return false
  end

  local start_dir = get_parent_dir(cfg.py_script_path)
  if start_dir == "" then
    local script_dir = get_script_dir()
    if script_dir ~= "" and script_dir ~= "." then
      start_dir = script_dir
    end
  end

  local wildcard = IS_WINDOWS
    and "Voxify Helper (*.exe;*.py)|*.exe;*.py|All files (*.*)|*.*"
    or "All files (*)|*|Python scripts (*.py)|*.py"

  local chosen = aegisub.dialog.open("Select Voxify Helper (.exe / binary / .py)", start_dir, "", wildcard, false, true)
  if type(chosen) == "string" and trim(chosen) ~= "" then
    cfg.py_script_path = trim(chosen)
    save_config(cfg, cfg_path)
    return true
  end
  return false
end

local function handle_browse_ffmpeg(cfg, cfg_path)
  if not (aegisub and aegisub.dialog and aegisub.dialog.open) then
    show_message(
      "Voxify",
      "File selector is not supported by this version of Aegisub. Please paste the path manually."
    )
    return false
  end

  local start_dir = get_parent_dir(cfg.ffmpeg_path)
  if start_dir == "" then
    local exe = IS_WINDOWS and "ffmpeg.exe" or "ffmpeg"
    local bin_dir = get_config_dir() .. SEP .. "bin"
    if file_exists(bin_dir .. SEP .. exe) then
      start_dir = bin_dir
    end
  end

  local wildcard = IS_WINDOWS
    and "FFmpeg (ffmpeg.exe)|ffmpeg.exe|Executables (*.exe)|*.exe|All files (*.*)|*.*"
    or "All files (*)|*"

  local chosen = aegisub.dialog.open("Select FFmpeg Executable", start_dir, "", wildcard, false, true)
  if type(chosen) == "string" and trim(chosen) ~= "" then
    cfg.ffmpeg_path = trim(chosen)
    save_config(cfg, cfg_path)
    return true
  end
  return false
end

local function handle_download_ffmpeg(cfg, cfg_path)
  if cfg.py_script_path == "" or not file_exists(cfg.py_script_path) then
    show_message(
      "Helper not found",
      "Please specify a valid path to voxify_cli (or voxify_cli.py) before downloading FFmpeg."
    )
    return
  end

  cfg_path = cfg_path or get_config_path()
  local out_path = temp_file_path("_voxify_dl.json")
  local ok = run_python_helper(cfg, {
    "--download-ffmpeg",
    "--config",
    shell_quote(cfg_path),
    "--out",
    shell_quote(out_path),
  })

  local raw = read_file(out_path)
  os.remove(out_path)

  local parsed = raw and json_decode(raw) or nil
  if ok and parsed and parsed.ok and parsed.ffmpeg_path then
    cfg.ffmpeg_path = parsed.ffmpeg_path
    save_config(cfg, cfg_path)
    show_message("FFmpeg downloaded", "Installed to:\n" .. parsed.ffmpeg_path)
  else
    local err_msg = (parsed and parsed.error) or "Failed to download FFmpeg. Check the helper path (voxify_cli / voxify_cli.py) and your internet connection."
    show_message("FFmpeg download failed", err_msg)
  end
end

local function run_voxify(subtitles, selected_lines)
  local audio_file, audio_err = resolve_loaded_audio(subtitles)
  if not audio_file then
    show_message("Voxify — No Audio Loaded", audio_err)
    aegisub.cancel()
    return
  end

  if not selected_lines or #selected_lines == 0 then
    show_message("Voxify — No Lines Selected", "Please select at least one dialogue line first.")
    aegisub.cancel()
    return
  end

  local cfg_path = get_config_path()
  local cfg_existed = file_exists(cfg_path)
  local cfg = load_config(cfg_path)
  if not cfg_existed then
    save_config(cfg, cfg_path)
  end

  local buttons = { "Transcribe", "Browse Helper", "Browse FFmpeg", "ffmpeg doesn't exist", "Cancel" }
  local btn_ids = { ok = "Transcribe", cancel = "Cancel" }

  while true do
    local pressed, res = aegisub.dialog.display(build_dialog(cfg), buttons, btn_ids)
    if not pressed or pressed == "Cancel" then
      aegisub.cancel()
      return
    end

    apply_dialog_values(cfg, res)
    save_config(cfg, cfg_path)

    if pressed == "Browse Helper" then
      handle_browse_helper(cfg, cfg_path)
    elseif pressed == "Browse FFmpeg" then
      handle_browse_ffmpeg(cfg, cfg_path)
    elseif pressed == "ffmpeg doesn't exist" then
      handle_download_ffmpeg(cfg, cfg_path)
    elseif pressed == "Transcribe" then
      break
    end
  end

  if cfg.py_script_path == "" or not file_exists(cfg.py_script_path) then
    show_message(
      "Voxify — Missing Helper",
      "Helper not found:\n" .. (cfg.py_script_path ~= "" and cfg.py_script_path or "(empty)")
    )
    aegisub.cancel()
    return
  end

  if cfg.api_url == "" then
    show_message("Voxify — Missing API URL", "Please enter your Voxify Worker /api/transcribe URL.")
    aegisub.cancel()
    return
  end

  local job_lines = {}
  for i = 1, #selected_lines do
    local idx = selected_lines[i]
    local line = subtitles[idx]
    if line and line.class == "dialogue" and (line.end_time or 0) > (line.start_time or 0) then
      table.insert(job_lines, {
        index = idx,
        start_ms = line.start_time,
        end_ms = line.end_time,
      })
    end
  end

  if #job_lines == 0 then
    show_message(
      "Voxify — Invalid Selection",
      "No dialogue lines with positive duration were found in the selection."
    )
    aegisub.cancel()
    return
  end

  local job = {
    mode = (cfg.mode == MODE_SPAN) and "span" or "per_line",
    task = (cfg.task == TASK_TRANSLATE) and "translate" or "transcribe",
    language = LANGUAGE_CODES[cfg.language] or "auto",
    vad_filter = true,
    initial_prompt = cfg.initial_prompt,
    api_url = cfg.api_url,
    access_token = cfg.access_token,
    audio_file = audio_file,
    ffmpeg_path = cfg.ffmpeg_path,
    lines = job_lines,
  }

  local job_path = temp_file_path("_voxify_job.json")
  local out_path = temp_file_path("_voxify_out.json")

  local wrote, write_err = write_file(job_path, json_encode(job))
  if not wrote then
    show_message("Voxify — Temp File Error", "Could not write job file: " .. tostring(write_err))
    aegisub.cancel()
    return
  end

  local ok = run_python_helper(cfg, {
    "--job",
    shell_quote(job_path),
    "--out",
    shell_quote(out_path),
  })

  local raw_out = read_file(out_path)
  os.remove(job_path)
  os.remove(out_path)

  local parsed = raw_out and json_decode(raw_out) or nil
  if not ok or not parsed or not parsed.ok then
    local err_msg = (parsed and parsed.error)
      or "Transcription failed. Check helper path (voxify_cli / voxify_cli.py), FFmpeg path, and Worker API URL."
    show_message("Voxify — Transcription Error", err_msg)
    aegisub.cancel()
    return
  end

  local new_selection = apply_transcription_results(subtitles, selected_lines, parsed)
  if #new_selection == 0 then
    show_message("Voxify — Empty Result", "No speech was detected in the selected audio range.")
    aegisub.cancel()
    return
  end

  aegisub.set_undo_point("Voxify Transcribe")
  return new_selection
end

if aegisub and aegisub.register_macro then
  aegisub.register_macro(script_name, script_description, run_voxify)
end

if _G.VOXIFY_TEST_MODE then
  return {
    json_encode = json_encode,
    json_decode = json_decode,
    get_config_dir = get_config_dir,
    get_config_path = get_config_path,
    get_parent_dir = get_parent_dir,
    load_config = load_config,
    save_config = save_config,
    build_dialog = build_dialog,
    apply_dialog_values = apply_dialog_values,
    handle_browse_helper = handle_browse_helper,
    handle_browse_ffmpeg = handle_browse_ffmpeg,
    is_python_script = is_python_script,
    suggest_py_script_path = suggest_py_script_path,
    build_helper_command = build_helper_command,
    resolve_loaded_audio = resolve_loaded_audio,
    apply_transcription_results = apply_transcription_results,
    run_voxify = run_voxify,
    MODE_PER_LINE = MODE_PER_LINE,
    MODE_SPAN = MODE_SPAN,
    TASK_TRANSCRIBE = TASK_TRANSCRIBE,
    TASK_TRANSLATE = TASK_TRANSLATE,
  }
end
