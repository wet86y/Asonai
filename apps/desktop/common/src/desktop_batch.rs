//! 本机与配对客户端共用的有序桌面批次。整批解析完成后才允许第一个动作。
use serde_json::{json, Value};
use std::time::{Duration, Instant};

struct Step {
    operation: &'static str, // 已映射的内部动作
    arguments: Value,        // 仅显式系统步骤可使用前台输入
}

fn valid_element(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|v| !v.is_empty() && v.len() <= 1024)
}

fn parse(step: &Value) -> Option<Step> {
    let window = &step["window"];
    let id = window["windowId"].as_u64()?;
    if id == 0
        || id > isize::MAX as u64
        || window["processId"].as_u64()? == 0
        || !window["title"].is_string()
        || !window["className"].is_string()
        || !window["executablePath"].is_string()
        || !window["rect"].is_object()
        || step.as_object()?.len() != 3
    {
        return None;
    }
    let mut input = step["input"].clone();
    let fields = input.as_object()?;
    let only = |keys: &[&str]| fields.keys().all(|k| keys.contains(&k.as_str()));
    let integer = |key: &str| {
        input[key]
            .as_i64()
            .is_some_and(|v| i32::try_from(v).is_ok())
    };
    let element = valid_element(&input["elementId"]);
    let point = integer("x") && integer("y");
    let pointer = (element && !fields.contains_key("x") && !fields.contains_key("y"))
        || (point && !fields.contains_key("elementId"));
    let operation = match step["kind"].as_str()? {
        "click"
            if pointer
                && only(&[
                    "elementId",
                    "x",
                    "y",
                    "button",
                    "clickCount",
                    "holdMs",
                    "modifiers",
                ])
                && (!fields.contains_key("holdMs")
                    || (1..=500).contains(&input["holdMs"].as_u64()?))
                && (!fields.contains_key("modifiers")
                    || input["modifiers"].as_array().is_some_and(|keys| {
                        (1..=3).contains(&keys.len())
                            && keys
                                .iter()
                                .all(|k| matches!(k.as_str(), Some("ctrl" | "shift" | "alt")))
                    }))
                && matches!(input["button"].as_str(), Some("left" | "right" | "middle"))
                && (!fields.contains_key("clickCount")
                    || input["clickCount"].as_u64() == Some(2) && input["button"] == "left") =>
        {
            "click"
        }
        "type"
            if element
                && only(&["elementId", "text"])
                && input["text"].as_str()?.encode_utf16().count() <= 10_000 =>
        {
            "type"
        }
        "key"
            if only(&["keys"])
                && !input["keys"].as_str()?.trim().is_empty()
                && input["keys"].as_str()?.encode_utf16().count() <= 256 =>
        {
            "key"
        }
        "scroll"
            if only(&["direction", "amount", "elementId"])
                && (!fields.contains_key("elementId") || element)
                && (1..=100).contains(&input["amount"].as_u64()?)
                && matches!(
                    input["direction"].as_str(),
                    Some("up" | "down" | "page-up" | "page-down")
                ) =>
        {
            "scroll"
        }
        "move" if pointer && only(&["elementId", "x", "y", "drag"]) => {
            if let Some(drag) = fields.get("drag") {
                let size = drag.as_object()?.len();
                if !(element && size == 1 && valid_element(&drag["toElementId"])
                    || point
                        && size == 2
                        && ["toX", "toY"]
                            .iter()
                            .all(|k| drag[*k].as_i64().is_some_and(|n| i32::try_from(n).is_ok())))
                {
                    return None;
                }
            }
            "move"
        }
        "native_control" => {
            let within = |key: &str| integer(key) && input[key].as_i64().unwrap().abs() <= 100;
            match input["action"].as_str()? {
                "activate" | "show" if fields.len() == 1 => (),
                "type" | "paste"
                    if fields.len() == 2
                        && (1..=10000)
                            .contains(&input["text"].as_str()?.encode_utf16().count()) =>
                {
                    ()
                }
                "key"
                    if fields.len() == 2
                        && (1..=256).contains(&input["key"].as_str()?.encode_utf16().count()) =>
                {
                    ()
                }
                "move" if fields.len() == 3 && point => (),
                "click"
                    if fields.len() == 4
                        && point
                        && matches!(input["button"].as_str(), Some("left" | "right")) =>
                {
                    ()
                }
                "drag" if fields.len() == 5 && point && integer("toX") && integer("toY") => (),
                "scroll"
                    if fields.len() == 5
                        && point
                        && within("deltaLinesX")
                        && within("deltaLinesY")
                        && (input["deltaLinesX"] != 0 || input["deltaLinesY"] != 0) =>
                {
                    ()
                }
                _ => return None,
            }
            for key in [
                "windowId",
                "processId",
                "title",
                "className",
                "executablePath",
                "rect",
                "generation",
                "origin",
            ] {
                input[key] = window[key].clone();
            }
            return Some(Step {
                operation: "cua.control",
                arguments: input,
            });
        }
        "probe" => {
            let ms = input["timeoutMs"].as_u64()?;
            let wait = (1..=10000).contains(&ms);
            let known = element && only(&["elementId", "condition", "timeoutMs"]);
            match input["condition"].as_str()? {
                "read" if known && ms == 0 => (),
                "value"
                    if element
                        && wait
                        && only(&["elementId", "condition", "timeoutMs", "value"])
                        && input["value"].as_str()?.encode_utf16().count() <= 2048 =>
                {
                    ()
                }
                "enabled" | "disabled" | "focused" | "gone" if known && wait => (),
                "window"
                    if wait
                        && valid_element(&input["title"])
                        && only(&["condition", "title", "timeoutMs"]) =>
                {
                    ()
                }
                "control"
                    if wait
                        && valid_element(&input["name"])
                        && valid_element(&input["role"])
                        && only(&["condition", "name", "role", "timeoutMs"]) =>
                {
                    ()
                }
                _ => return None,
            }
            return Some(Step {
                operation: "cua.probe",
                arguments: json!({"window":window,"input":input}),
            });
        }
        "window_control" => {
            match input["action"].as_str()? {
                "move" if fields.len() == 3 && integer("x") && integer("y") => (),
                "resize"
                    if fields.len() == 3
                        && integer("width")
                        && integer("height")
                        && input["width"].as_u64()? > 0
                        && input["height"].as_u64()? > 0 =>
                {
                    ()
                }
                "minimize" | "maximize" | "restore" | "close" if fields.len() == 1 => (),
                _ => return None,
            }
            "windowControl"
        }
        "invoke" if element && only(&["elementId", "pattern", "value"]) => {
            match input["pattern"].as_str()? {
                "setValue" if input["value"].is_string() => (),
                "setRangeValue" | "transform_rotate" if input["value"].is_number() => (),
                "transform_move" | "transform_resize" | "scroll_percent" => {
                    let pattern = input["pattern"].as_str()?;
                    let pair = input["value"].as_object()?;
                    let names = match pattern {
                        "transform_move" => ["x", "y"],
                        "transform_resize" => ["width", "height"],
                        _ => ["horizontalPercent", "verticalPercent"],
                    };
                    if pair.len() != 2
                        || !names.iter().all(|key| {
                            pair.get(*key)
                                .and_then(Value::as_f64)
                                .is_some_and(|n| match pattern {
                                    "transform_resize" => n > 0.,
                                    "scroll_percent" => n == -1. || (0.0..=100.0).contains(&n),
                                    _ => true,
                                })
                        })
                    {
                        return None;
                    }
                }
                "invoke"
                | "toggle"
                | "select"
                | "addToSelection"
                | "removeFromSelection"
                | "expand"
                | "collapse"
                | "scrollIntoView"
                    if !fields.contains_key("value") =>
                {
                    ()
                }
                _ => return None,
            }
            "invokePattern"
        }
        _ => return None,
    };
    input["windowId"] = json!(id);
    input["hardware"] = json!(false);
    if operation == "type" {
        input["rollback"] = json!(true);
    }
    Some(Step {
        operation,
        arguments: json!({"request":input,"focusFallback":false,"origin":window["origin"]}),
    })
}

// 批次引用只能消费更早的、同一作用域的匹配结果，不能引用任意回执字段。
fn reference(steps: &[Value], index: usize, number: u64, condition: &str) -> Result<usize, String> {
    let source = number
        .checked_sub(1)
        .filter(|n| *n < index as u64)
        .ok_or("只能引用已完成的前序步骤")? as usize;
    let prior = &steps[source];
    let anchor = &prior["window"];
    let target = &steps[index]["window"];
    if prior["kind"] != "probe"
        || prior["input"]["condition"] != condition
        || anchor["windowId"] != target["windowId"]
        || anchor["origin"] != target["origin"]
        || condition == "control" && anchor["fromStep"] != target["fromStep"]
    {
        return Err("前序结果类型或所属窗口不匹配".into());
    }
    Ok(source)
}

#[derive(Default)]
struct Binding {
    window: Option<usize>,
    control: Option<usize>,
}

fn binding(steps: &[Value], index: usize) -> Result<Binding, String> {
    let step = &steps[index];
    let input = &step["input"];
    let window = step["window"]
        .get("fromStep")
        .map(|n| {
            reference(
                steps,
                index,
                n.as_u64().ok_or("窗口步骤编号无效")?,
                "window",
            )
        })
        .transpose()?;
    let control = input["elementId"]
        .as_str()
        .and_then(|s| s.strip_prefix('$'))
        .map(|n| {
            reference(
                steps,
                index,
                n.parse().map_err(|_| "控件步骤编号无效")?,
                "control",
            )
        })
        .transpose()?;
    if window.is_some()
        && control.is_none()
        && !(step["kind"] == "window_control"
            || step["kind"] == "probe" && input["condition"] == "control")
        || control.is_some() && input.get("drag").is_some()
    {
        return Err("新窗口只支持窗口管理和按条件查找控件，不能沿用原窗口坐标或拖动目标".into());
    }
    Ok(Binding { window, control })
}

fn stopped(index: usize) -> Value {
    json!({"index":index,"ok":false,"executed":false,
        "error":{"code":"BATCH_CANCELLED","message":"授权已撤销或批次已取消。"}})
}

pub(crate) fn cancelled(id: &str, total: usize) -> Value {
    json!({"protocol_version":1,"request_id":id,"ok":false,"outcome_unknown":false,
        "error":{"completed_count":0,"total_steps":total,"completed_steps":[stopped(0)],
                 "continued_after_failure":false}})
}

#[cfg(test)]
fn execute(
    id: &str,
    args: &Value,
    timeout: Duration,
    check: impl FnMut() -> bool,
    send: impl FnMut(&str, &str, &Value, Duration) -> Result<Value, String>,
) -> Result<Value, String> {
    execute_guarded(id, args, timeout, None, check, send)
}

pub(super) fn execute_guarded(
    id: &str,
    args: &Value,
    timeout: Duration,
    guard: Option<&super::BatchGuard>,
    mut check: impl FnMut() -> bool,
    mut send: impl FnMut(&str, &str, &Value, Duration) -> Result<Value, String>,
) -> Result<Value, String> {
    let start = Instant::now();
    let budget = timeout.min(Duration::from_secs(30));
    let raw = args["steps"].as_array().ok_or("批次缺少步骤列表")?;
    if !(1..=32).contains(&raw.len())
        || id.len() > 120
        || !args.as_object().is_some_and(|o| {
            o.len() == 1
                || o.len() == 2 && matches!(args["feedback"].as_str(), Some("auto" | "structure"))
        })
        || serde_json::to_vec(args).map_err(|e| e.to_string())?.len() > 240 * 1024
    {
        return Err("批次超过允许范围".into());
    }
    let steps = raw
        .iter()
        .map(parse)
        .collect::<Option<Vec<_>>>()
        .ok_or("批次含无效参数，未派发")?;
    let bindings = (0..raw.len())
        .map(|i| binding(raw, i))
        .collect::<Result<Vec<_>, _>>()?;
    let mut resolved = vec![Value::Null; raw.len()];
    let mut completed = Vec::new();
    let mut unknown = false;
    let mut unknown_reason = None; // 仅保留本机固定分类，不回显任意失败正文
    let total = steps.len();
    let mut last = Value::Null;
    for (index, (mut step, binding)) in steps.into_iter().zip(bindings).enumerate() {
        let ready = check();
        if guard.is_some_and(super::BatchGuard::stopped) {
            completed.push(stopped(index));
            break;
        }
        if !ready || start.elapsed() >= budget {
            completed.push(
                json!({"index":index,"ok":false,"executed":false,"error":"交互桌面不可用或批次到期"}),
            );
            break;
        }
        let probe = step.operation == "cua.probe";
        last = raw[index]["window"].clone();
        if let Some(source) = binding.window {
            let mut window = resolved[source]["target"].clone();
            window["origin"] = resolved[source]["origin"].clone();
            last = window.clone();
            if probe {
                step.arguments["window"] = window;
            } else {
                step.arguments["request"]["windowId"] = window["windowId"].clone();
                step.arguments["origin"] = window["origin"].clone();
            }
        }
        if let Some(source) = binding.control {
            let matched = &resolved[source];
            let input = &mut step.arguments[if probe { "input" } else { "request" }];
            input["elementId"] = matched["elementId"].clone();
            if step.operation == "click"
                && input["button"] == "left"
                && input.get("clickCount").is_none()
                && input.get("holdMs").is_none()
                && input.get("modifiers").is_none()
                && matched["invoke"] == true
            {
                step.operation = "invokePattern";
                input.as_object_mut().unwrap().remove("button");
                input["pattern"] = json!("invoke");
            }
        }
        let request = format!("{}:{}", id, index + 1);
        let remaining = budget.saturating_sub(start.elapsed());
        let reply = match send(&request, step.operation, &step.arguments, remaining) {
            Ok(v)
                if v["request_id"] == request
                    && v["protocol_version"] == 1
                    && v["ok"].is_boolean()
                    && v.get("outcome_unknown").is_none_or(|flag| flag == false) =>
            {
                v
            }
            Ok(v) if v["request_id"] == request && v["protocol_version"] == 1 && v["outcome_unknown"] == true => {
                let detail = v["error"].as_str().unwrap_or("");
                unknown_reason = ["USER_TAKEOVER","POINTER_MOVED","FOREGROUND_DENIED","INPUT_FOCUS_CHANGED","TEXT_PARTIAL","INPUT_BLOCKED","WINDOW_CHANGED"]
                    .into_iter().find(|code| detail.ends_with(&format!("({code})")));
                unknown = true;
                break;
            }
            _ => {
                unknown = true;
                break;
            }
        };
        if reply["ok"] != true {
            if reply["outcome_unknown"] != false {
                unknown = true;
            } else {
                completed.push(
                    json!({"index":index,"ok":false,"executed":false,"error":reply["error"]}),
                );
            }
            break;
        }
        let mut result = reply["result"].clone();
        if probe && matches!(result["condition"].as_str(), Some("window" | "control")) {
            if result["condition"] == "window"
                && (!result["target"]["windowId"].is_u64() || !valid_element(&result["origin"]))
                || result["condition"] == "control" && !valid_element(&result["elementId"])
            {
                completed.push(
                    json!({"index":index,"ok":false,"executed":false,"error":"未取得有效目标"}),
                );
                break;
            }
            if result["condition"] == "window" {
                last = result["target"].clone();
            }
            resolved[index] = result.clone();
            for name in ["target", "origin", "elementId", "invoke"] {
                result.as_object_mut().unwrap().remove(name);
            }
        }
        let confirmed = if step.operation == "cua.control" {
            result["dispatched"] == true
                && ["windowId", "action", "generation"]
                    .iter()
                    .all(|k| result[*k] == step.arguments[*k])
        } else if probe {
            result["condition"] == step.arguments["input"]["condition"]
        } else {
            result["dispatched"] == true
        };
        if !confirmed {
            unknown = true;
            break;
        }
        if step.operation == "type"
            && (reply["result"]["textMatches"] != true || reply["result"]["restored"] == true)
        {
            completed.push(json!({"index":index,"ok":false,"executed":true,"error":{
                "code":"TEXT_NOT_VERIFIED","restored":reply["result"]["restored"],
                "message":"正文替换未通过读回，已停止后续步骤。"}}));
            break;
        }
        completed.push(json!({"index":index,"ok":true,"result":result}));
    }
    let count = completed.iter().filter(|step| step["ok"] == true).count();
    let success = count == total;
    if unknown {
        completed.push(
            json!({"index":count,"ok":false,"unknown":true,"error":"本步骤回执未知，禁止重放"}),
        );
    }
    let mut summary = json!({"completed_steps":completed,"completed_count":count,"total_steps":total,"continued_after_failure":false});
    if unknown {
        summary["code"] = json!("DESKTOP_OUTCOME_UNKNOWN");
        if let Some(reason) = unknown_reason { summary["native_reason"] = json!(reason); }
    } else if args.get("feedback").is_some()
        && !last.is_null()
        && (!success || raw[total - 1]["input"]["action"] != "close")
        && check()
        && !guard.is_some_and(super::BatchGuard::stopped)
        && budget.saturating_sub(start.elapsed()) > Duration::from_secs(2)
    {
        // 反馈失败不改变已交付的动作事实。结构与普通观察共用执行器和票据，不重新派发远端作业。
        let target = json!({"target":{"windowId":last["windowId"]},"includePixels":false,"maxElements":100,"maxDepth":16});
        let remaining = budget
            .saturating_sub(start.elapsed())
            .saturating_sub(Duration::from_millis(500));
        if let Ok(reply) = send(&format!("{id}:end"), "tree", &target, remaining) {
            let mut data = reply["result"].clone();
            let same_target = |snapshot: &Value| {
                ["windowId", "processId", "className", "executablePath"]
                    .iter()
                    .all(|k| snapshot[*k] == last[*k])
            };
            if reply["ok"] == true && same_target(&data["snapshot"]) {
                let readable = data["elements"].as_array().is_some_and(|rows| {
                    rows.iter().any(|el| {
                        !matches!(
                            el["controlType"].as_str(),
                            Some("Window" | "Pane" | "Group" | "Custom")
                        ) || el["name"].as_str().is_some_and(|s| {
                            !s.is_empty() && el["name"] != data["snapshot"]["title"]
                        })
                    })
                });
                let visual = raw
                    .iter()
                    .any(|s| s["input"].get("x").is_some() && s["kind"] != "window_control");
                if args["feedback"] == "auto"
                    && (!success || visual || !readable)
                    && !guard.is_some_and(super::BatchGuard::stopped)
                    && budget.saturating_sub(start.elapsed()) > Duration::from_secs(1)
                {
                    let capture = json!({"window_id":last["windowId"],"include_image":true});
                    if let Ok(frame) = send(
                        &format!("{id}:frame"),
                        "window.capture",
                        &capture,
                        budget.saturating_sub(start.elapsed()),
                    ) {
                        if same_target(&frame["snapshot"])
                            && ["rect", "title"]
                                .iter()
                                .all(|k| frame["snapshot"][*k] == data["snapshot"][*k])
                        {
                            data["snapshot"]["shotHash"] = frame["snapshot"]["shotHash"].clone();
                            data["window_image"] = frame["image"].clone();
                        }
                    }
                }
                if !readable {
                    data["structure_status"] = json!("empty");
                    data["elements"] = json!([]);
                    data["snapshot"]["treeHash"] = json!("");
                }
                if readable || data.get("window_image").is_some() {
                    summary["observation"] = data;
                    let fits = |value: &Value| {
                        serde_json::to_vec(value).is_ok_and(|v| v.len() <= 240 * 1024)
                    };
                    if !fits(&summary) {
                        summary["observation"]
                            .as_object_mut()
                            .unwrap()
                            .remove("window_image");
                        if !readable || !fits(&summary) {
                            summary.as_object_mut().unwrap().remove("observation");
                        }
                    }
                }
            }
        }
    }
    let mut response =
        json!({"protocol_version":1,"request_id":id,"ok":success,"outcome_unknown":unknown});
    response[if success { "result" } else { "error" }] = summary;
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Value {
        let window = json!({"windowId":99,"processId":10,"className":"Demo","title":"夹具","executablePath":"fixture.exe","rect":{}});
        json!({"steps":[
          {"kind":"click","window":window,"input":{"elementId":"1.2","button":"left"}},
          {"kind":"type","window":window,"input":{"elementId":"1.3","text":"hello"}},
          {"kind":"key","window":window,"input":{"keys":"ENTER"}}]})
    }
    #[test]
    fn invalid_forward_and_cross_window_references_stop_before_any_action() {
        let mut v = fixture();
        v["steps"][1]["kind"] = json!("probe");
        v["steps"][1]["input"] =
            json!({"condition":"control","role":"Button","name":"OK","timeoutMs":3000});
        v["steps"][2]["kind"] = json!("click");
        for invalid in ["$0", "$1", "$3", "$4", "$-1"] {
            v["steps"][2]["input"] = json!({"elementId":invalid,"button":"left"});
            assert!(execute(
                "bad",
                &v,
                Duration::from_secs(1),
                || true,
                |_, _, _, _| panic!("不得派发")
            )
            .is_err());
        }
        v["steps"][2]["input"]["elementId"] = json!("$2");
        v["steps"][2]["window"]["windowId"] = json!(101);
        assert!(execute(
            "bad",
            &v,
            Duration::from_secs(1),
            || true,
            |_, _, _, _| panic!("不得派发")
        )
        .is_err());
    }

    #[test]
    fn matching_retains_button_semantics_and_feedback_failure_keeps_delivery() {
        let mut v = fixture();
        v["feedback"] = json!("auto");
        v["steps"][1]["kind"] = json!("probe");
        v["steps"][1]["input"] =
            json!({"condition":"control","role":"Button","name":"OK","timeoutMs":3000});
        v["steps"][2]["kind"] = json!("click");
        v["steps"][2]["input"] = json!({"elementId":"$2","button":"left"});
        let mut sent = vec![];
        let result = execute(
            "target",
            &v,
            Duration::from_secs(5),
            || true,
            |id, op, args, _| {
                sent.push(op.to_owned());
                let data = match op {
                    "tree" => return Err("尾部采集不可用".into()),
                    "cua.probe" => json!({"condition":"control","elementId":"1.21","invoke":true}),
                    "invokePattern" => {
                        assert_eq!(args["request"]["elementId"], "1.21");
                        assert_eq!(args["request"]["pattern"], "invoke");
                        json!({"dispatched":true})
                    }
                    _ => json!({"dispatched":true}),
                };
                Ok(json!({"protocol_version":1,"request_id":id,"ok":true,"result":data}))
            },
        )
        .unwrap();
        assert_eq!(sent, ["click", "cua.probe", "invokePattern", "tree"]);
        assert_eq!(result["ok"], true);
        assert_eq!(result["result"]["completed_count"], 3);
        assert!(result["result"].get("observation").is_none());
        assert!(!result.to_string().contains("1.21"));
    }

    #[test]
    fn bounded_probe_is_validated_before_dispatch() {
        let mut value = fixture();
        value["steps"][1]["kind"] = json!("probe");
        value["steps"][1]["input"] =
            json!({"elementId":"1.3","condition":"enabled","timeoutMs":3000});
        let step = parse(&value["steps"][1]).unwrap();
        assert_eq!(step.operation, "cua.probe");
        value["steps"][1]["input"]["timeoutMs"] = json!(10001);
        assert!(execute(
            "probe",
            &value,
            Duration::from_secs(30),
            || true,
            |_, _, _, _| panic!("非法等待不得先派发")
        )
        .is_err());
    }
    #[test]
    fn first_failure_stops_batch_and_keeps_step_ids() {
        let mut calls = vec![];
        let v = execute(
            "task-1",
            &fixture(),
            Duration::from_secs(30),
            || true,
            |id, _, args, _| {
                calls.push(id.to_string());
                assert_eq!(args["request"]["windowId"], 99);
                Ok(json!({"protocol_version":1,"request_id":id,"ok":calls.len()==1,"outcome_unknown":false,"result":{"dispatched":true}}))
            },
        )
        .unwrap();
        assert_eq!(calls, ["task-1:1", "task-1:2"]);
        assert_eq!(v["error"]["completed_count"], 1);
        assert_eq!(v["error"]["total_steps"], 3);
    }
    #[test]
    fn preflight_rejects_injected_fields_before_first_step() {
        let mut v = fixture();
        v["steps"][2]["input"]["hardware"] = json!(true);
        assert!(execute(
            "task",
            &v,
            Duration::from_secs(1),
            || true,
            |_, _, _, _| panic!()
        )
        .is_err());
    }
    #[test]
    fn incomplete_receipt_keeps_confirmed_prefix_and_never_sends_tail() {
        let mut calls = 0;
        let result = execute("partial", &fixture(), Duration::from_secs(1), || true, |id, _, _, _| {
            calls += 1;
            if calls == 1 {
                Ok(json!({"protocol_version":1,"request_id":id,"ok":true,"result":{"delivered":"posted","dispatched":true}}))
            } else {
                Err("模拟断线".into())
            }
        }).unwrap();
        assert_eq!(calls, 2);
        assert_eq!(result["outcome_unknown"], true);
        assert_eq!(result["error"]["completed_steps"][0]["ok"], true);
        assert_eq!(result["error"]["completed_steps"][1]["unknown"], true);
        assert_eq!(result["error"]["total_steps"], 3);
    }

    #[test]
    fn failed_text_verification_stops_before_confirm_key() {
        let mut calls = 0;
        let result = execute("partial", &fixture(), Duration::from_secs(1), || true, |id, _, _, _| {
            calls += 1;
            Ok(json!({"protocol_version":1,"request_id":id,"ok":true,"result":{"dispatched":true,"textMatches":false}}))
        }).unwrap();
        assert_eq!(calls, 2);
        assert_eq!(
            result["error"]["completed_steps"][1]["error"]["code"],
            "TEXT_NOT_VERIFIED"
        );
    }

    #[test]
    fn cancellation_during_dispatch_keeps_prefix_or_unknown_and_never_replays() {
        for lost in [true, false] {
            let mut session = super::super::BatchSession::default();
            let guard = session.register("task", 1);
            let mut calls = 0;
            let receipt = execute_guarded("task", &fixture(), Duration::from_secs(3), Some(&guard),
                || true, |id, _, _, _| {
                    calls += 1;
                    session.cancel("task", 1);
                    if lost { return Err("断线".into()); }
                    Ok(json!({"protocol_version":1,"request_id":id,"ok":true,"result":{"dispatched":true}}))
                }).unwrap();
            assert_eq!(calls, 1);
            assert_eq!(receipt["outcome_unknown"], lost);
            if !lost {
                assert_eq!(receipt["error"]["completed_count"], 1);
                assert_eq!(
                    receipt["error"]["completed_steps"][1]["error"]["code"],
                    "BATCH_CANCELLED"
                );
            }
        }
    }

    #[test]
    fn cancellation_during_target_check_stops_before_send() {
        let mut session = super::super::BatchSession::default();
        let guard = session.register("task", 0);
        let receipt = execute_guarded(
            "task",
            &fixture(),
            Duration::from_secs(3),
            Some(&guard),
            || {
                session.cancel("task", 0);
                true
            },
            |_, _, _, _| panic!("不应派发"),
        )
        .unwrap();
        assert_eq!(receipt, cancelled("task", 3));
    }

    #[test]
    fn missing_delivery_and_explicit_rejection_are_distinct() {
        for rejected in [false, true] {
            let result = execute("task", &fixture(), Duration::from_secs(1), || true, |id, _, _, _| {
                Ok(json!({"protocol_version":1,"request_id":id,"ok":!rejected,"outcome_unknown":false}))
            }).unwrap();
            assert_eq!(result["outcome_unknown"], !rejected);
            assert_eq!(result["error"]["completed_count"], 0);
            if rejected {
                assert_eq!(result["error"]["completed_steps"][0]["executed"], false);
            }
        }
    }

    #[test]
    fn desktop_unavailable_and_unknown_reply_stop_later_steps() {
        let v = execute(
            "task",
            &fixture(),
            Duration::from_secs(1),
            || false,
            |_, _, _, _| panic!(),
        )
        .unwrap();
        assert_eq!(v["error"]["completed_steps"][0]["executed"], false);
        let mut n = 0;
        let v = execute(
            "task",
            &fixture(),
            Duration::from_secs(1),
            || true,
            |_, _, _, _| {
                n += 1;
                Err("断线".into())
            },
        )
        .unwrap();
        assert_eq!(n, 1);
        assert_eq!(v["outcome_unknown"], true);
    }
}
