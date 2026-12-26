# Adapted from aws-samples/siem-on-amazon-opensearch-service, source/lambda/es_loader_stopper/index.py
# https://github.com/aws-samples/siem-on-amazon-opensearch-service
# commit e3ce5730318f4d7d6a6e7fe99be5869796565aac
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# 가져온 것: put_function_concurrency(0)으로 함수를 멈추고 확인한 뒤 SNS로 알리는 흐름.
# 바꾼 것: 자동 해제(UNTHROTTLE)는 뺐고, 이번 달 누적 호출·GB-초 검사(한 시간마다)를 더했고,
# 이미 멈춰 있으면 다시 알리지 않는다.
"""학교 창구를 무료 한도 전에 멈춘다. SNS(경보·예산)로 불리면 바로, 일정으로 불리면 이번 달 누적을 본다."""

import os
from datetime import UTC, datetime


def _client(name: str):
    import boto3  # Lambda 런타임에 들어 있다

    return boto3.client(name)


def _month_sum(cloudwatch, metric: str, now: datetime) -> float:
    # GetMetricStatistics는 CloudWatch 무료 API 호출에 들어간다(GetMetricData는 아니다).
    start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    reply = cloudwatch.get_metric_statistics(
        Namespace="AWS/Lambda", MetricName=metric,
        Dimensions=[{"Name": "FunctionName", "Value": os.environ["GATEWAY_FUNCTION"]}],
        StartTime=start, EndTime=now, Period=86400, Statistics=["Sum"])
    return sum(point["Sum"] for point in reply["Datapoints"])


def over_limit(cloudwatch, now: datetime) -> str | None:
    calls = _month_sum(cloudwatch, "Invocations", now)
    gb_seconds = _month_sum(cloudwatch, "Duration", now) / 1000 * float(os.environ["MEMORY_GB"])
    print(f"month calls={int(calls)} gb_seconds={int(gb_seconds)}")
    if calls >= float(os.environ["MAX_CALLS"]) or gb_seconds >= float(os.environ["MAX_GB_SECONDS"]):
        return f"이번 달 누적 호출 {int(calls)}건, {int(gb_seconds)} GB-초"
    return None


def throttle(client, reason: str) -> None:
    function = os.environ["GATEWAY_FUNCTION"]
    if client.get_function_concurrency(FunctionName=function).get("ReservedConcurrentExecutions") == 0:
        return
    try:
        reply = client.put_function_concurrency(FunctionName=function, ReservedConcurrentExecutions=0)
        if reply["ReservedConcurrentExecutions"] != 0:
            raise RuntimeError("reserved concurrency is not zero")
    except Exception:
        _notify("학교 창구를 멈추지 못했어요",
                f"{reason}\n콘솔에서 {function}의 예약 동시 실행을 0으로 바꾸세요.")
        raise
    _notify("학교 창구를 멈췄어요",
            f"{reason}\n\n다시 켜기:\naws lambda delete-function-concurrency "
            f"--function-name {function} --region ap-northeast-2")


def _notify(subject: str, message: str) -> None:
    try:
        _client("sns").publish(TopicArn=os.environ["NOTICE_TOPIC"], Subject=subject, Message=message)
    except Exception as exc:
        print(f"notify failed: {type(exc).__name__}")


def lambda_handler(event, context):
    if event.get("Records"):   # SNS: CloudWatch 경보 또는 AWS Budgets
        reason = "CloudWatch 경보 또는 예산 알림이 왔어요"
    else:
        reason = over_limit(_client("cloudwatch"), datetime.now(UTC))
    if reason:
        throttle(_client("lambda"), reason)
