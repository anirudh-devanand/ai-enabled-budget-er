"""Bound the whole multipart body before a file can roll over to disk."""

import json
import uuid
from dataclasses import dataclass
from typing import Literal

from fastapi import HTTPException, Request
from iso4217 import Currency
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator
from python_multipart.exceptions import MultipartParseError
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

FILE_LIMIT = 5_000_000
BODY_LIMIT = FILE_LIMIT + 128_000
ROW_LIMIT = 2000


def money_code(value: str) -> str:
    code = value.strip().upper()
    if Currency(code).exponent not in (0, 2):
        raise ValueError("Unsupported currency precision")
    return code


class Options(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    household_id: uuid.UUID
    account_name: str = Field(default="Imported account", max_length=120)
    institution_name: str = Field(default="Statement import", max_length=120)
    account_type: Literal["chequing", "savings", "credit", "investment"] = "chequing"
    currency: str = "CAD"
    date_order: Literal["auto", "dmy", "mdy"] = "auto"
    sign_mode: Literal["auto", "signed", "invert"] = "auto"
    purpose: Literal["import", "assistant"] = "import"

    @field_validator("currency")
    @classmethod
    def supported_currency(cls, code: str) -> str:
        return money_code(code)

    @field_validator("account_name", "institution_name")
    @classmethod
    def check_name(cls, value: str) -> str:
        if not value.isprintable():
            raise ValueError("Invalid name")
        return value


@dataclass
class Upload:
    options: Options
    content: bytes
    format: Literal["csv", "pdf"]
    preview_id: str | None = None
    selected_ids: list[str] | None = None


async def read_upload(request: Request, *, confirmation: bool = False) -> Upload:
    if request.headers.get("content-type", "").split(";")[0].lower() != "multipart/form-data":
        raise HTTPException(400, "Choose a PDF or CSV file to upload.")

    async def limited_stream():
        size = 0
        async for chunk in request.stream():
            size += len(chunk)
            if size > BODY_LIMIT:
                raise MultiPartException("too large")
            yield chunk

    parser = MultiPartParser(
        request.headers, limited_stream(), max_fields=12, max_files=1, max_part_size=96_000
    )
    # Starlette renamed max_file_size to spool_max_size in 0.46. The request
    # cap applies before the parser sees a chunk, including chunked uploads.
    parser.spool_max_size = BODY_LIMIT
    parser.max_file_size = BODY_LIMIT
    try:
        form = await parser.parse()
    except (MultiPartException, MultipartParseError, LookupError, ValueError) as exc:
        if str(exc) == "too large":
            raise HTTPException(413, "Choose a statement smaller than 5 MB.") from None
        raise HTTPException(400, "Upload one PDF or CSV with the statement settings.") from None

    try:
        fields = dict(form)
        file = fields.pop("file", None)
        if len(form.multi_items()) != len(form) or not isinstance(file, UploadFile):
            raise HTTPException(400, "Choose one statement file.")
        suffix = (file.filename or "").lower().rsplit(".", 1)[-1]
        if suffix not in {"pdf", "csv"}:
            raise HTTPException(400, "Choose a CSV or a text-based PDF, not a workbook or image.")
        content = await file.read()
        if not content:
            raise HTTPException(400, "The file is empty.")
        if len(content) > FILE_LIMIT:
            raise HTTPException(413, "Choose a statement smaller than 5 MB.")
        if (suffix == "pdf") != content.startswith(b"%PDF-"):
            raise HTTPException(400, "The file contents do not match the selected format.")
        for name in ("account_name", "institution_name"):
            if not str(fields.get(name, "")).strip():
                fields.pop(name, None)
        preview_id = selected = None
        if confirmation:
            preview_id = fields.pop("preview_id", "")
            selected = json.loads(fields.pop("selected_ids", "[]"))
            if (
                not isinstance(preview_id, str)
                or not preview_id.isascii()
                or len(preview_id) != 64
                or not isinstance(selected, list)
                or not 0 < len(selected) <= ROW_LIMIT
                or any(not isinstance(i, str) or len(i) > 32 for i in selected)
                or len(set(selected)) != len(selected)
            ):
                raise HTTPException(400, "Review the file and choose the rows to import.")
        return Upload(Options.model_validate(fields), content, suffix, preview_id, selected)
    except (ValidationError, ValueError, RecursionError, TypeError):
        raise HTTPException(400, "Check the statement settings, currency and selected rows.") from None
    finally:
        await form.close()
