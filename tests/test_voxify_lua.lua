-- Unit tests for aegisub/voxify.lua (Lua 5.1 compatible)

_G.VOXIFY_TEST_MODE = true

local last_message = nil
local cancel_called = false
local undo_point = nil
local mock_props = { audio_file = "", video_file = "" }

_G.aegisub = {
  register_macro = function() end,
  decode_path = function(p)
    if p == "?script" then
      return "/tmp/anime_ep01"
    elseif p == "?user" then
      return "/tmp/aegisub_user"
    end
    return p
  end,
  project_properties = function()
    return mock_props
  end,
  dialog = {
    display = function(cfg_dlg, buttons)
      last_message = cfg_dlg
      return "OK", {}
    end,
  },
  cancel = function()
    cancel_called = true
  end,
  set_undo_point = function(name)
    undo_point = name
  end,
}

local vox = dofile("aegisub/voxify.lua")

local function assert_eq(actual, expected, msg)
  if actual ~= expected then
    error(string.format("%s: expected [%s], got [%s]", msg or "assert_eq", tostring(expected), tostring(actual)))
  end
end

-- 1. Pure Lua JSON round-trip (ASCII, Japanese UTF-8, \uXXXX, surrogate pairs, nested arrays/objects)
do
  local original = {
    mode = "per_line",
    vad_filter = true,
    count = 42,
    negative = -3.5,
    prompt = "Frieren, 君の名前は？",
    escaped = 'line1\nline2\t"quoted"\\slash',
    lines = {
      { index = 1, start_ms = 1000, end_ms = 2500 },
      { index = 2, start_ms = 3000, end_ms = 4500 },
    },
  }
  local encoded = vox.json_encode(original)
  local decoded, err = vox.json_decode(encoded)
  assert(err == nil, "JSON decode error: " .. tostring(err))
  assert_eq(decoded.mode, "per_line", "mode")
  assert_eq(decoded.vad_filter, true, "vad_filter")
  assert_eq(decoded.count, 42, "count")
  assert_eq(decoded.negative, -3.5, "negative")
  assert_eq(decoded.prompt, "Frieren, 君の名前は？", "japanese utf-8")
  assert_eq(decoded.escaped, 'line1\nline2\t"quoted"\\slash', "escaped chars")
  assert_eq(#decoded.lines, 2, "array length")
  assert_eq(decoded.lines[2].end_ms, 4500, "nested array field")

  -- \uXXXX decoding (including Japanese kanji 君 = \u541b and emoji surrogate pair)
  local udec, uerr = vox.json_decode('{"jp":"\\u541b","emoji":"\\uD83D\\uDE00"}')
  assert(uerr == nil, "unicode decode error: " .. tostring(uerr))
  assert_eq(udec.jp, "君", "\\u541b")
  assert_eq(udec.emoji, "\240\159\152\128", "surrogate pair emoji")
end

-- 2. Config load/save in voxify_workers.json (preserves sibling keys)
do
  local tmp_cfg = os.tmpname()
  local f = io.open(tmp_cfg, "wb")
  f:write('{"unrelated_key":"keep_me","voxify":{"api_url":"https://old.example/api/transcribe"}}')
  f:close()

  local cfg = vox.load_config(tmp_cfg)
  assert_eq(cfg.api_url, "https://old.example/api/transcribe", "loaded api_url")
  cfg.api_url = "https://new.example/api/transcribe"
  cfg.access_token = "tok123"
  cfg.language = "Japanese (ja)"
  cfg.py_script_path = "/opt/voxify_cli.py"
  cfg.ffmpeg_path = "/opt/bin/ffmpeg"
  assert(vox.save_config(cfg, tmp_cfg), "save_config failed")

  local rawf = io.open(tmp_cfg, "rb")
  local raw = rawf:read("*a")
  rawf:close()
  local doc = vox.json_decode(raw)
  assert_eq(doc.unrelated_key, "keep_me", "preserve unrelated key")
  assert_eq(doc.voxify.api_url, "https://new.example/api/transcribe", "saved api_url")
  assert_eq(doc.voxify.access_token, "tok123", "saved access_token")
  assert_eq(doc.voxify.language, "Japanese (ja)", "saved language")
  assert_eq(doc.voxify.py_script_path, "/opt/voxify_cli.py", "saved py_script_path")
  assert_eq(doc.voxify.ffmpeg_path, "/opt/bin/ffmpeg", "saved ffmpeg_path")

  os.remove(tmp_cfg)
end

-- 3. Audio track resolution & cancellation cases
do
  -- Empty audio -> nil
  mock_props = { audio_file = "", video_file = "" }
  local p, err = vox.resolve_loaded_audio({})
  assert_eq(p, nil, "empty audio returns nil")
  assert(err ~= nil, "empty audio returns error")

  -- ?dummy audio -> nil
  mock_props = { audio_file = "?dummy:23.976:40000:1280:720:47:163:254:", video_file = "" }
  p, err = vox.resolve_loaded_audio({})
  assert_eq(p, nil, "dummy audio returns nil")
  assert(err ~= nil, "dummy audio returns error")

  -- ?video with valid video
  mock_props = { audio_file = "?video", video_file = "ep01.mkv" }
  p, err = vox.resolve_loaded_audio({})
  assert_eq(p, "/tmp/anime_ep01/ep01.mkv", "?video resolves relative to ?script")
  assert_eq(err, nil, "no error for ?video")

  -- ?video with dummy video -> nil
  mock_props = { audio_file = "?video", video_file = "?dummy:23.976:100" }
  p, err = vox.resolve_loaded_audio({})
  assert_eq(p, nil, "?video with dummy video returns nil")
  assert(err ~= nil, "error expected for dummy video")

  -- Fallback to [Aegisub Project Garbage] in subtitles table
  mock_props = { audio_file = "", video_file = "" }
  local subs_with_garbage = {
    { class = "info", section = "Aegisub Project Garbage", key = "Audio File", value = "clip.wav" },
  }
  p, err = vox.resolve_loaded_audio(subs_with_garbage)
  assert_eq(p, "/tmp/anime_ep01/clip.wav", "garbage fallback resolves relative audio")
  assert_eq(err, nil, "no error for garbage fallback")

  -- run_voxify cancels if no audio loaded
  cancel_called = false
  mock_props = { audio_file = "", video_file = "" }
  vox.run_voxify({}, { 1 })
  assert_eq(cancel_called, true, "run_voxify calls aegisub.cancel() when no audio loaded")
end

-- Helper mock subtitles container matching Aegisub's subtitles.insert API
local function make_subs(initial)
  local list = {}
  for i = 1, #initial do
    list[i] = initial[i]
  end
  list.insert = function(idx, line)
    table.insert(list, idx, line)
  end
  return list
end

-- 4. Non-destructive appending in per_line mode
do
  local subs = make_subs({
    { class = "dialogue", start_time = 1000, end_time = 2000, style = "Default", text = "orig 1" },
    { class = "dialogue", start_time = 3000, end_time = 4500, style = "Default", text = "orig 2" },
    { class = "dialogue", start_time = 5000, end_time = 6000, style = "Default", text = "untouched" },
  })
  local sel = vox.apply_transcription_results(subs, { 1, 2 }, {
    ok = true,
    mode = "per_line",
    items = {
      { source_index = 2, start_ms = 3000, end_ms = 4500, text = "trans 2" },
      { source_index = 1, start_ms = 1000, end_ms = 2000, text = "trans 1" },
    },
  })
  assert_eq(#subs, 5, "per_line total count")
  assert_eq(subs[1].text, "orig 1", "orig 1 preserved")
  assert_eq(subs[2].text, "trans 1", "trans 1 appended after orig 1")
  assert_eq(subs[2].start_time, 1000, "trans 1 start_time")
  assert_eq(subs[3].text, "orig 2", "orig 2 preserved")
  assert_eq(subs[4].text, "trans 2", "trans 2 appended after orig 2")
  assert_eq(subs[4].end_time, 4500, "trans 2 end_time")
  assert_eq(subs[5].text, "untouched", "line 3 untouched")
  assert_eq(sel[1], 2, "new selection[1]")
  assert_eq(sel[2], 4, "new selection[2]")
end

-- 5. Non-destructive appending in span mode
do
  local subs = make_subs({
    { class = "dialogue", start_time = 10000, end_time = 12000, style = "Main", layer = 1, actor = "Hero", text = "orig 1" },
    { class = "dialogue", start_time = 13000, end_time = 16000, style = "Main", layer = 1, actor = "Hero", text = "orig 2" },
  })
  local sel = vox.apply_transcription_results(subs, { 1, 2 }, {
    ok = true,
    mode = "span",
    span_start_ms = 10000,
    segments = {
      { start_ms = 10200, end_ms = 12500, text = "seg A" },
      { start_ms = 12800, end_ms = 15900, text = "seg B" },
    },
  })
  assert_eq(#subs, 4, "span total count")
  assert_eq(subs[1].text, "orig 1", "span orig 1 preserved")
  assert_eq(subs[2].text, "orig 2", "span orig 2 preserved")
  assert_eq(subs[3].text, "seg A", "span seg A appended")
  assert_eq(subs[3].start_time, 10200, "seg A start_time")
  assert_eq(subs[3].end_time, 12500, "seg A end_time")
  assert_eq(subs[3].style, "Main", "seg A style cloned")
  assert_eq(subs[3].actor, "Hero", "seg A actor cloned")
  assert_eq(subs[4].text, "seg B", "span seg B appended")
  assert_eq(subs[4].start_time, 12800, "seg B start_time")
  assert_eq(subs[4].end_time, 15900, "seg B end_time")
  assert_eq(sel[1], 3, "span selection[1]")
  assert_eq(sel[2], 4, "span selection[2]")
end

-- 6. Compiled binary detection and direct execution command building
do
  assert_eq(vox.is_python_script("/opt/voxify_cli.py"), true, ".py is python")
  assert_eq(vox.is_python_script("C:\\tools\\VOXIFY_CLI.PY"), true, ".PY is python")
  assert_eq(vox.is_python_script("C:\\tools\\voxify_cli.exe"), false, ".exe is binary")
  assert_eq(vox.is_python_script("/opt/voxify_cli"), false, "extensionless is binary")

  local py_cmd = vox.build_helper_command(
    { python_bin = "python3", py_script_path = "/opt/voxify_cli.py" },
    { "--help" }
  )
  assert_eq(py_cmd, "'python3' '/opt/voxify_cli.py' --help", "python helper command")

  local bin_cmd = vox.build_helper_command(
    { python_bin = "python3", py_script_path = "/opt/voxify_cli" },
    { "--help" }
  )
  assert_eq(bin_cmd, "'/opt/voxify_cli' --help", "compiled binary command omits python3")

  -- suggest_py_script_path prefers sibling compiled binary over .py fallback
  local tmp_dir = os.tmpname()
  os.remove(tmp_dir)
  assert(os.execute("mkdir -p '" .. tmp_dir .. "'") == 0, "mkdir tmp_dir failed")

  local py_file = tmp_dir .. "/voxify_cli.py"
  local bin_file = tmp_dir .. "/voxify_cli"
  local f1 = io.open(py_file, "wb")
  f1:write("# stub\n")
  f1:close()
  assert_eq(vox.suggest_py_script_path(tmp_dir), py_file, "falls back to .py when only .py exists")

  local f2 = io.open(bin_file, "wb")
  f2:write("bin")
  f2:close()
  assert_eq(vox.suggest_py_script_path(tmp_dir), bin_file, "prefers binary over .py when both exist")

  os.remove(py_file)
  os.remove(bin_file)
  os.execute("rmdir '" .. tmp_dir .. "'")
end

-- 7. Dialog layout sizing, textbox config, and non-overlapping grid cells
do
  local dlg_cfg = {
    mode = vox.MODE_PER_LINE,
    task = vox.TASK_TRANSCRIBE,
    language = "Auto-detect",
    initial_prompt = "Frieren, Fern",
    api_url = "https://example.workers.dev/api/transcribe",
    access_token = "",
    py_script_path = "/opt/voxify/voxify_cli",
    ffmpeg_path = "/opt/bin/ffmpeg",
  }
  local controls = vox.build_dialog(dlg_cfg)
  local occupied = {}
  local prompt_ctrl = nil
  local input_count = 0

  for i = 1, #controls do
    local c = controls[i]
    if c.class == "dropdown" or c.class == "edit" or c.class == "textbox" then
      input_count = input_count + 1
      assert_eq(c.x, 1, "input x for " .. tostring(c.name))
      assert_eq(c.width, 40, "input width for " .. tostring(c.name))
    end
    if c.name == "initial_prompt" then
      prompt_ctrl = c
    end
    for x = c.x, c.x + (c.width or 1) - 1 do
      for y = c.y, c.y + (c.height or 1) - 1 do
        local key = x .. ":" .. y
        assert(not occupied[key], "overlapping grid cell at " .. key .. " for " .. tostring(c.name or c.label))
        occupied[key] = true
      end
    end
  end

  assert_eq(input_count, 8, "expected 8 input controls")
  assert(prompt_ctrl ~= nil, "initial_prompt control missing")
  assert_eq(prompt_ctrl.class, "textbox", "initial_prompt class")
  assert_eq(prompt_ctrl.height, 2, "initial_prompt height")
  assert_eq(prompt_ctrl.y, 3, "initial_prompt y")
  assert_eq(prompt_ctrl.text, "Frieren, Fern", "initial_prompt text")
end

-- 8. Newline flattening in apply_dialog_values
do
  local cfg = {
    mode = vox.MODE_PER_LINE,
    task = vox.TASK_TRANSCRIBE,
    language = "Auto-detect",
    initial_prompt = "",
    api_url = "",
    access_token = "",
    py_script_path = "",
    ffmpeg_path = "",
  }
  vox.apply_dialog_values(cfg, {
    initial_prompt = "  Frieren,\nFern\r\nStark  ",
    api_url = "  https://example.workers.dev/api/transcribe  ",
  })
  assert_eq(cfg.initial_prompt, "Frieren, Fern Stark", "initial_prompt newlines flattened")
  assert_eq(cfg.api_url, "https://example.workers.dev/api/transcribe", "api_url trimmed")
end

-- 9. get_parent_dir edge cases
do
  assert_eq(vox.get_parent_dir("/usr/local/bin/ffmpeg"), "/usr/local/bin", "unix nested path")
  assert_eq(vox.get_parent_dir("/ffmpeg"), "/", "unix root child")
  assert_eq(vox.get_parent_dir("C:\\tools\\voxify_cli.exe"), "C:\\tools", "windows path")
  assert_eq(vox.get_parent_dir("ffmpeg"), "", "bare command")
  assert_eq(vox.get_parent_dir(""), "", "empty string")
end

-- 10. Browse Helper / Browse FFmpeg handlers & end-to-end run_voxify loop
do
  local orig_display = _G.aegisub.dialog.display
  local orig_open = _G.aegisub.dialog.open
  local open_calls = {}
  local next_open_result = nil

  _G.aegisub.dialog.open = function(message, dir, file, wildcard, allow_multiple, must_exist)
    table.insert(open_calls, {
      message = message,
      dir = dir,
      file = file,
      wildcard = wildcard,
      allow_multiple = allow_multiple,
      must_exist = must_exist,
    })
    assert_eq(type(message), "string", "open arg 1 message must be string")
    assert_eq(type(dir), "string", "open arg 2 dir must be string")
    assert_eq(type(file), "string", "open arg 3 file must be string")
    assert_eq(type(wildcard), "string", "open arg 4 wildcard must be string")
    assert_eq(allow_multiple, false, "open arg 5 allow_multiple")
    assert_eq(must_exist, true, "open arg 6 must_exist")
    return next_open_result
  end

  local tmp_cfg = os.tmpname()
  local cfg = vox.load_config(tmp_cfg)
  cfg.py_script_path = "/opt/voxify/voxify_cli"
  cfg.ffmpeg_path = "/opt/bin/ffmpeg"

  -- Selecting a helper updates cfg and persists to disk
  next_open_result = "/usr/local/bin/voxify_cli"
  assert_eq(vox.handle_browse_helper(cfg, tmp_cfg), true, "browse helper returns true on pick")
  assert_eq(cfg.py_script_path, "/usr/local/bin/voxify_cli", "cfg.py_script_path updated")
  assert_eq(open_calls[1].dir, "/opt/voxify", "helper picker starts in parent dir")
  local reloaded = vox.load_config(tmp_cfg)
  assert_eq(reloaded.py_script_path, "/usr/local/bin/voxify_cli", "helper path persisted")

  -- Cancelling helper picker preserves existing path
  next_open_result = nil
  assert_eq(vox.handle_browse_helper(cfg, tmp_cfg), false, "browse helper returns false on cancel")
  assert_eq(cfg.py_script_path, "/usr/local/bin/voxify_cli", "helper path preserved on cancel")

  -- Selecting ffmpeg updates cfg and persists to disk
  next_open_result = "/usr/bin/ffmpeg"
  assert_eq(vox.handle_browse_ffmpeg(cfg, tmp_cfg), true, "browse ffmpeg returns true on pick")
  assert_eq(cfg.ffmpeg_path, "/usr/bin/ffmpeg", "cfg.ffmpeg_path updated")
  assert_eq(open_calls[3].dir, "/opt/bin", "ffmpeg picker starts in parent dir")
  reloaded = vox.load_config(tmp_cfg)
  assert_eq(reloaded.ffmpeg_path, "/usr/bin/ffmpeg", "ffmpeg path persisted")

  -- Cancelling ffmpeg picker preserves existing path
  next_open_result = nil
  assert_eq(vox.handle_browse_ffmpeg(cfg, tmp_cfg), false, "browse ffmpeg returns false on cancel")
  assert_eq(cfg.ffmpeg_path, "/usr/bin/ffmpeg", "ffmpeg path preserved on cancel")

  os.remove(tmp_cfg)

  -- End-to-end run_voxify dialog loop (saving/restoring real config path to keep $HOME clean)
  local real_cfg_path = vox.get_config_path()
  local real_cfg_dir = vox.get_parent_dir(real_cfg_path)
  local had_real_cfg = false
  local orig_real_cfg = nil
  local rf = io.open(real_cfg_path, "rb")
  if rf then
    had_real_cfg = true
    orig_real_cfg = rf:read("*a")
    rf:close()
  end

  local function find_field_text(dlg, name)
    for i = 1, #dlg do
      if dlg[i].name == name then
        return dlg[i].text
      end
    end
    return nil
  end

  local step = 0
  local expected_buttons = { "Transcribe", "Browse Helper", "Browse FFmpeg", "ffmpeg doesn't exist", "Cancel" }
  mock_props = { audio_file = "/tmp/anime_ep01/ep01.mkv", video_file = "" }
  cancel_called = false

  _G.aegisub.dialog.display = function(dlg, buttons)
    step = step + 1
    assert_eq(#buttons, #expected_buttons, "button count")
    for i = 1, #expected_buttons do
      assert_eq(buttons[i], expected_buttons[i], "button " .. i)
    end
    if step == 1 then
      next_open_result = "/opt/custom/voxify_cli"
      return "Browse Helper", {
        py_script_path = "/old/voxify_cli",
        ffmpeg_path = "/old/ffmpeg",
      }
    elseif step == 2 then
      assert_eq(find_field_text(dlg, "py_script_path"), "/opt/custom/voxify_cli", "dialog reopened with picked helper")
      next_open_result = "/opt/custom/ffmpeg"
      return "Browse FFmpeg", {
        py_script_path = "/opt/custom/voxify_cli",
        ffmpeg_path = "/old/ffmpeg",
      }
    elseif step == 3 then
      assert_eq(find_field_text(dlg, "ffmpeg_path"), "/opt/custom/ffmpeg", "dialog reopened with picked ffmpeg")
      return "Cancel", {}
    end
    error("Unexpected display step " .. tostring(step))
  end

  local ok_run, run_err = pcall(function()
    vox.run_voxify({}, { 1 })
  end)

  _G.aegisub.dialog.display = orig_display
  _G.aegisub.dialog.open = orig_open

  if had_real_cfg then
    local wf = io.open(real_cfg_path, "wb")
    if wf then
      wf:write(orig_real_cfg)
      wf:close()
    end
  else
    os.remove(real_cfg_path)
    if real_cfg_dir ~= "" then
      -- Only removes directory if empty, avoiding touching pre-existing Aegisub files
      os.execute("rmdir '" .. real_cfg_dir .. "' 2>/dev/null || true")
    end
  end

  assert(ok_run, "run_voxify loop failed: " .. tostring(run_err))
  assert_eq(step, 3, "expected 3 display calls in browse loop")
  assert_eq(cancel_called, true, "run_voxify cancels after Cancel button")
end

print("ALL LUA 5.1 TESTS PASSED")
