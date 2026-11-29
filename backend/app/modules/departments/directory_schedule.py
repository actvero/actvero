from datetime import UTC, datetime, timedelta, timezone
from typing import Literal

from pydantic import BaseModel, Field

BEIJING = timezone(timedelta(hours=8))


class DirectorySchedule(BaseModel):
    enabled: bool = False
    frequency: Literal["interval", "daily"] = "interval"
    interval_minutes: int = Field(default=15, ge=5, le=1440, strict=True)
    daily_at: str = Field(default="02:00", pattern=r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$")

    def next_due(self, after: datetime) -> datetime:
        if self.frequency == "interval":
            return after + timedelta(minutes=self.interval_minutes)
        local = after.astimezone(BEIJING)
        hour, minute = map(int, self.daily_at.split(":"))
        due = local.replace(hour=hour, minute=minute, second=0, microsecond=0)
        if due <= local:
            due += timedelta(days=1)
        return due.astimezone(UTC)
