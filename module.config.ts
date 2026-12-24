export const moduleConfig = {
  "manifestVersion": 1,
  "version": "0.1.0",
  "provides": {
    "provider": "1.0.0"
  },
  "requires": {
    "kernel.agent": "^1.2.0",
    "kernel.lifecycle": "^1.1.0"
  },
  "name": "remote",
  "description": "Remote Pi and Codex providers for Chrona Chat",
  "entry": "index.ts",
  "tools": [
    {
      "name": "health",
      "description": "health",
      "output": {
        "type": "object",
        "required": [
          "name",
          "supportsRunModel",
          "complete",
          "available",
          "sandboxed",
          "error"
        ],
        "properties": {
          "name": {
            "type": "string"
          },
          "supportsRunModel": {
            "type": "boolean"
          },
          "complete": {
            "type": "boolean"
          },
          "available": {
            "type": "boolean"
          },
          "sandboxed": {
            "type": "boolean"
          },
          "error": {
            "type": [
              "string",
              "null"
            ]
          }
        },
        "additionalProperties": false
      },
      "parameters": {
        "type": "object",
        "properties": {
          "providerId": {
            "type": "string"
          }
        },
        "required": [
          "providerId"
        ]
      },
      "visibility": [
        "kernel"
      ],
      "idempotent": false,
      "readOnly": true,
      "policy": "allow",
      "contract": "provider"
    },
    {
      "name": "start",
      "description": "start",
      "output": {
        "type": "object",
        "required": [
          "operationId"
        ],
        "properties": {
          "operationId": {
            "type": "string"
          }
        },
        "additionalProperties": false
      },
      "parameters": {
        "type": "object",
        "properties": {
          "operationId": {
            "type": "string"
          },
          "runId": {
            "type": "string"
          },
          "token": {
            "type": "string"
          },
          "lane": {
            "type": "string",
            "enum": [
              "foreground",
              "background"
            ]
          },
          "cwd": {
            "type": "string"
          },
          "sessionDir": {
            "type": "string"
          },
          "sessionId": {
            "anyOf": [
              {
                "type": "string"
              },
              {
                "type": "null"
              }
            ]
          },
          "prompt": {
            "type": "string"
          },
          "systemPrompt": {
            "type": "string"
          },
          "resources": {
            "type": "string",
            "enum": [
              "configured",
              "minimal"
            ]
          },
          "deadline": {
            "anyOf": [
              {
                "type": "string"
              },
              {
                "type": "null"
              }
            ]
          },
          "model": {
            "type": "string"
          },
          "images": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "mime": {
                  "type": "string"
                },
                "base64": {
                  "type": "string"
                }
              },
              "required": [
                "mime",
                "base64"
              ],
              "additionalProperties": false
            }
          },
          "extraTools": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "searchTools": {
            "type": "boolean"
          },
          "tools": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "name": {
                  "type": "string"
                },
                "description": {
                  "type": "string"
                },
                "parameters": {
                  "type": "object",
                  "properties": {},
                  "required": [],
                  "additionalProperties": true
                },
                "reference": {
                  "type": "string"
                },
                "direct": {
                  "type": "boolean"
                },
                "minimumWaitSeconds": {
                  "type": "number"
                },
                "namespace": {
                  "type": "object",
                  "properties": {
                    "name": {
                      "type": "string"
                    },
                    "description": {
                      "type": "string"
                    }
                  },
                  "required": [
                    "name",
                    "description"
                  ],
                  "additionalProperties": false
                }
              },
              "required": [
                "name",
                "description",
                "parameters",
                "reference"
              ],
              "additionalProperties": false
            }
          },
          "hostPaths": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "providerOptions": {
            "type": "object",
            "properties": {},
            "required": [],
            "additionalProperties": true
          },
          "configurationRevision": {
            "type": "string"
          },
          "callbacks": {
            "type": "string"
          },
          "providerId": {
            "type": "string"
          }
        },
        "required": [
          "operationId",
          "runId",
          "lane",
          "cwd",
          "sessionDir",
          "sessionId",
          "prompt",
          "systemPrompt",
          "resources",
          "deadline",
          "callbacks",
          "providerId"
        ]
      },
      "visibility": [
        "kernel"
      ],
      "idempotent": false,
      "policy": "allow",
      "contract": "provider"
    },
    {
      "name": "inspect",
      "description": "inspect",
      "output": {
        "type": "object",
        "required": [
          "query",
          "version",
          "data"
        ],
        "properties": {
          "query": {
            "type": "string"
          },
          "version": {
            "type": "integer"
          },
          "data": {
            "type": "object",
            "additionalProperties": true
          }
        },
        "additionalProperties": false
      },
      "parameters": {
        "type": "object",
        "properties": {
          "query": {
            "type": "string"
          },
          "version": {
            "type": "number"
          },
          "args": {
            "type": "object",
            "properties": {},
            "required": [],
            "additionalProperties": true
          },
          "operationId": {
            "type": "string"
          },
          "configurationRevision": {
            "type": "string"
          },
          "providerId": {
            "type": "string"
          }
        },
        "required": [
          "query",
          "version",
          "providerId"
        ]
      },
      "visibility": [
        "kernel"
      ],
      "idempotent": false,
      "readOnly": true,
      "policy": "allow",
      "contract": "provider"
    },
    {
      "name": "worktree",
      "description": "Create a detached worktree at the confirmed HEAD on the selected Pi node. Chat only.",
      "output": {
        "type": "object",
        "required": [
          "path",
          "base"
        ],
        "properties": {
          "path": {
            "type": "string"
          },
          "base": {
            "type": "string"
          }
        },
        "additionalProperties": false
      },
      "parameters": {
        "type": "object",
        "properties": {
          "providerId": {
            "type": "string"
          },
          "path": {
            "type": "string"
          },
          "base": {
            "type": "string"
          },
          "requestKey": {
            "type": "string"
          }
        },
        "required": [
          "providerId",
          "path",
          "base",
          "requestKey"
        ]
      },
      "agentTool": false,
      "agentCallable": false,
      "visibility": [
        "modules"
      ],
      "idempotent": true,
      "policy": "allow",
      "contract": "provider"
    },
    {
      "name": "status",
      "description": "status",
      "output": {
        "type": "object",
        "required": [
          "operationId",
          "outcome",
          "failure"
        ],
        "properties": {
          "operationId": {
            "type": "string"
          },
          "outcome": {
            "anyOf": [
              {
                "type": "object",
                "required": [
                  "outcome",
                  "sessionId",
                  "error"
                ],
                "properties": {
                  "outcome": {
                    "type": "string",
                    "enum": [
                      "finished",
                      "failed",
                      "timed_out",
                      "unavailable"
                    ]
                  },
                  "sessionId": {
                    "type": [
                      "string",
                      "null"
                    ]
                  },
                  "error": {
                    "type": [
                      "string",
                      "null"
                    ]
                  },
                  "stopEvidence": {
                    "type": "string",
                    "enum": [
                      "provider_idle",
                      "turn_cancelled"
                    ]
                  }
                },
                "additionalProperties": false
              },
              {
                "type": "null"
              }
            ]
          },
          "failure": {
            "type": "boolean"
          }
        },
        "additionalProperties": false
      },
      "parameters": {
        "type": "object",
        "properties": {
          "operationId": {
            "type": "string"
          }
        },
        "required": [
          "operationId"
        ]
      },
      "visibility": [
        "kernel"
      ],
      "idempotent": false,
      "readOnly": true,
      "policy": "allow",
      "contract": "provider"
    },
    {
      "name": "abort",
      "description": "abort",
      "output": {
        "type": "object",
        "required": [
          "requested"
        ],
        "properties": {
          "requested": {
            "type": "boolean",
            "const": true
          }
        },
        "additionalProperties": false
      },
      "parameters": {
        "type": "object",
        "properties": {
          "operationId": {
            "type": "string"
          }
        },
        "required": [
          "operationId"
        ]
      },
      "visibility": [
        "kernel"
      ],
      "idempotent": false,
      "policy": "allow",
      "contract": "provider"
    },
    {
      "name": "inject",
      "description": "inject",
      "output": {
        "type": "object",
        "required": [
          "accepted"
        ],
        "properties": {
          "accepted": {
            "type": "boolean",
            "const": true
          }
        },
        "additionalProperties": false
      },
      "parameters": {
        "type": "object",
        "properties": {
          "operationId": {
            "type": "string"
          },
          "message": {
            "type": "string"
          }
        },
        "required": [
          "operationId",
          "message"
        ]
      },
      "visibility": [
        "kernel"
      ],
      "idempotent": false,
      "policy": "allow",
      "contract": "provider"
    },
    {
      "name": "release",
      "description": "release",
      "output": {
        "type": "object",
        "required": [
          "released"
        ],
        "properties": {
          "released": {
            "type": "boolean",
            "const": true
          }
        },
        "additionalProperties": false
      },
      "parameters": {
        "type": "object",
        "properties": {
          "operationId": {
            "type": "string"
          }
        },
        "required": [
          "operationId"
        ]
      },
      "visibility": [
        "kernel"
      ],
      "idempotent": false,
      "policy": "allow",
      "contract": "provider"
    },
    {
      "name": "transcript",
      "description": "transcript",
      "output": {
        "anyOf": [
          {
            "type": "array",
            "items": {
              "anyOf": [
                {
                  "type": "object",
                  "required": [
                    "at",
                    "kind",
                    "text"
                  ],
                  "properties": {
                    "id": {
                      "type": "string"
                    },
                    "messageId": {
                      "type": "string"
                    },
                    "at": {
                      "type": "string"
                    },
                    "kind": {
                      "type": "string",
                      "const": "text"
                    },
                    "text": {
                      "type": "string"
                    },
                    "thinking": {
                      "type": "boolean",
                      "const": true
                    },
                    "partial": {
                      "type": "boolean",
                      "const": true
                    }
                  },
                  "additionalProperties": false
                },
                {
                  "type": "object",
                  "required": [
                    "at",
                    "kind",
                    "inputDigest"
                  ],
                  "properties": {
                    "id": {
                      "type": "string"
                    },
                    "at": {
                      "type": "string"
                    },
                    "kind": {
                      "type": "string",
                      "const": "user"
                    },
                    "inputDigest": {
                      "type": "string"
                    }
                  },
                  "additionalProperties": false
                },
                {
                  "type": "object",
                  "required": [
                    "at",
                    "kind",
                    "tool",
                    "args"
                  ],
                  "properties": {
                    "id": {
                      "type": "string"
                    },
                    "messageId": {
                      "type": "string"
                    },
                    "at": {
                      "type": "string"
                    },
                    "kind": {
                      "type": "string",
                      "const": "tool"
                    },
                    "callId": {
                      "type": "string"
                    },
                    "tool": {
                      "type": "string"
                    },
                    "args": {
                      "type": "string"
                    },
                    "partial": {
                      "type": "boolean",
                      "const": true
                    },
                    "argumentChars": {
                      "type": "integer"
                    },
                    "toolPhase": {
                      "type": "string",
                      "enum": [
                        "generating",
                        "ready",
                        "executing",
                        "interrupted"
                      ]
                    },
                    "output": {
                      "type": "string"
                    },
                    "subagent": {
                      "type": "object",
                      "required": [
                        "version"
                      ],
                      "properties": {
                        "version": {
                          "type": "number",
                          "const": 1
                        }
                      },
                      "additionalProperties": true
                    }
                  },
                  "additionalProperties": false
                },
                {
                  "type": "object",
                  "required": [
                    "at",
                    "kind",
                    "tool",
                    "text",
                    "error"
                  ],
                  "properties": {
                    "id": {
                      "type": "string"
                    },
                    "at": {
                      "type": "string"
                    },
                    "kind": {
                      "type": "string",
                      "const": "result"
                    },
                    "callId": {
                      "type": "string"
                    },
                    "tool": {
                      "type": "string"
                    },
                    "text": {
                      "type": "string"
                    },
                    "error": {
                      "type": "boolean"
                    },
                    "batchDetails": {
                      "type": "object",
                      "required": [
                        "items",
                        "total",
                        "succeeded",
                        "failed"
                      ],
                      "properties": {
                        "items": {
                          "type": "array",
                          "items": {
                            "type": "object",
                            "required": [
                              "index",
                              "toolName",
                              "isError",
                              "resultText",
                              "truncated"
                            ],
                            "properties": {
                              "index": {
                                "type": "integer"
                              },
                              "toolName": {
                                "type": "string",
                                "enum": [
                                  "read",
                                  "grep",
                                  "find",
                                  "ls",
                                  "bash"
                                ]
                              },
                              "isError": {
                                "type": "boolean"
                              },
                              "resultText": {
                                "type": "string"
                              },
                              "truncated": {
                                "type": "boolean"
                              }
                            },
                            "additionalProperties": false
                          }
                        },
                        "total": {
                          "type": "integer"
                        },
                        "succeeded": {
                          "type": "integer"
                        },
                        "failed": {
                          "type": "integer"
                        }
                      },
                      "additionalProperties": false
                    },
                    "subagent": {
                      "type": "object",
                      "required": [
                        "version"
                      ],
                      "properties": {
                        "version": {
                          "type": "number",
                          "const": 1
                        }
                      },
                      "additionalProperties": true
                    }
                  },
                  "additionalProperties": false
                }
              ]
            }
          },
          {
            "type": "object",
            "required": [
              "items",
              "nextCursor",
              "gaps"
            ],
            "properties": {
              "items": {
                "type": "array",
                "items": {
                  "anyOf": [
                    {
                      "type": "object",
                      "required": [
                        "at",
                        "kind",
                        "text"
                      ],
                      "properties": {
                        "id": {
                          "type": "string"
                        },
                        "messageId": {
                          "type": "string"
                        },
                        "at": {
                          "type": "string"
                        },
                        "kind": {
                          "type": "string",
                          "const": "text"
                        },
                        "text": {
                          "type": "string"
                        },
                        "thinking": {
                          "type": "boolean",
                          "const": true
                        },
                        "partial": {
                          "type": "boolean",
                          "const": true
                        }
                      },
                      "additionalProperties": false
                    },
                    {
                      "type": "object",
                      "required": [
                        "at",
                        "kind",
                        "inputDigest"
                      ],
                      "properties": {
                        "id": {
                          "type": "string"
                        },
                        "at": {
                          "type": "string"
                        },
                        "kind": {
                          "type": "string",
                          "const": "user"
                        },
                        "inputDigest": {
                          "type": "string"
                        }
                      },
                      "additionalProperties": false
                    },
                    {
                      "type": "object",
                      "required": [
                        "at",
                        "kind",
                        "tool",
                        "args"
                      ],
                      "properties": {
                        "id": {
                          "type": "string"
                        },
                        "messageId": {
                          "type": "string"
                        },
                        "at": {
                          "type": "string"
                        },
                        "kind": {
                          "type": "string",
                          "const": "tool"
                        },
                        "callId": {
                          "type": "string"
                        },
                        "tool": {
                          "type": "string"
                        },
                        "args": {
                          "type": "string"
                        },
                        "partial": {
                          "type": "boolean",
                          "const": true
                        },
                        "argumentChars": {
                          "type": "integer"
                        },
                        "toolPhase": {
                          "type": "string",
                          "enum": [
                            "generating",
                            "ready",
                            "executing",
                            "interrupted"
                          ]
                        },
                        "output": {
                          "type": "string"
                        },
                        "subagent": {
                          "type": "object",
                          "required": [
                            "version"
                          ],
                          "properties": {
                            "version": {
                              "type": "number",
                              "const": 1
                            }
                          },
                          "additionalProperties": true
                        }
                      },
                      "additionalProperties": false
                    },
                    {
                      "type": "object",
                      "required": [
                        "at",
                        "kind",
                        "tool",
                        "text",
                        "error"
                      ],
                      "properties": {
                        "id": {
                          "type": "string"
                        },
                        "at": {
                          "type": "string"
                        },
                        "kind": {
                          "type": "string",
                          "const": "result"
                        },
                        "callId": {
                          "type": "string"
                        },
                        "tool": {
                          "type": "string"
                        },
                        "text": {
                          "type": "string"
                        },
                        "error": {
                          "type": "boolean"
                        },
                        "batchDetails": {
                          "type": "object",
                          "required": [
                            "items",
                            "total",
                            "succeeded",
                            "failed"
                          ],
                          "properties": {
                            "items": {
                              "type": "array",
                              "items": {
                                "type": "object",
                                "required": [
                                  "index",
                                  "toolName",
                                  "isError",
                                  "resultText",
                                  "truncated"
                                ],
                                "properties": {
                                  "index": {
                                    "type": "integer"
                                  },
                                  "toolName": {
                                    "type": "string",
                                    "enum": [
                                      "read",
                                      "grep",
                                      "find",
                                      "ls",
                                      "bash"
                                    ]
                                  },
                                  "isError": {
                                    "type": "boolean"
                                  },
                                  "resultText": {
                                    "type": "string"
                                  },
                                  "truncated": {
                                    "type": "boolean"
                                  }
                                },
                                "additionalProperties": false
                              }
                            },
                            "total": {
                              "type": "integer"
                            },
                            "succeeded": {
                              "type": "integer"
                            },
                            "failed": {
                              "type": "integer"
                            }
                          },
                          "additionalProperties": false
                        },
                        "subagent": {
                          "type": "object",
                          "required": [
                            "version"
                          ],
                          "properties": {
                            "version": {
                              "type": "number",
                              "const": 1
                            }
                          },
                          "additionalProperties": true
                        }
                      },
                      "additionalProperties": false
                    }
                  ]
                }
              },
              "nextCursor": {
                "type": [
                  "string",
                  "null"
                ]
              },
              "gaps": {
                "type": "array",
                "items": {
                  "type": "object",
                  "required": [
                    "reason"
                  ],
                  "properties": {
                    "reason": {
                      "type": "string"
                    }
                  },
                  "additionalProperties": false
                }
              }
            },
            "additionalProperties": false
          }
        ]
      },
      "parameters": {
        "type": "object",
        "properties": {
          "providerId": {
            "type": "string"
          },
          "sessionDir": {
            "type": "string"
          },
          "limit": {
            "type": "number"
          },
          "runId": {
            "type": "string"
          },
          "page": {
            "type": "boolean"
          },
          "cursor": {
            "type": "string"
          }
        },
        "required": [
          "providerId",
          "sessionDir",
          "limit"
        ]
      },
      "visibility": [
        "kernel"
      ],
      "idempotent": false,
      "readOnly": true,
      "policy": "allow",
      "contract": "provider"
    },
    {
      "name": "settings",
      "description": "Read or update remote Pi host configurations and test host connectivity.",
      "output": {
        "anyOf": [
          {
            "type": "object",
            "required": [
              "version",
              "sections",
              "values"
            ],
            "properties": {
              "version": {
                "type": "number",
                "const": 1
              },
              "banners": {
                "type": "array",
                "items": {
                  "type": "object",
                  "required": [
                    "tone",
                    "text"
                  ],
                  "properties": {
                    "tone": {
                      "type": "string",
                      "enum": [
                        "warning",
                        "info"
                      ]
                    },
                    "text": {
                      "type": "string"
                    }
                  },
                  "additionalProperties": false
                }
              },
              "sections": {
                "type": "array",
                "items": {
                  "type": "object",
                  "required": [
                    "id",
                    "title"
                  ],
                  "properties": {
                    "id": {
                      "type": "string"
                    },
                    "title": {
                      "type": "string"
                    }
                  },
                  "additionalProperties": true
                }
              },
              "values": {
                "type": "object",
                "properties": {},
                "additionalProperties": true
              }
            },
            "additionalProperties": false
          },
          {
            "type": "object",
            "required": [
              "ok",
              "message"
            ],
            "properties": {
              "ok": {
                "type": "boolean"
              },
              "message": {
                "type": "string"
              }
            },
            "additionalProperties": false
          }
        ]
      },
      "parameters": {
        "type": "object",
        "properties": {
          "action": {
            "type": "string",
            "enum": [
              "read",
              "upsert-item",
              "delete-item",
              "item-action"
            ]
          },
          "collection": {
            "type": "string"
          },
          "item": {
            "type": "object",
            "properties": {
              "slug": {
                "type": "string"
              },
              "name": {
                "type": "string"
              },
              "endpoint": {
                "type": "string"
              },
              "enabled": {
                "type": "boolean"
              },
              "updatePolicy": {
                "anyOf": [
                  {
                    "type": "string",
                    "enum": [
                      "manual",
                      "idle",
                      "notify"
                    ]
                  },
                  {
                    "type": "string"
                  }
                ]
              }
            },
            "required": [
              "slug",
              "name",
              "endpoint",
              "enabled"
            ],
            "additionalProperties": false
          },
          "itemKey": {
            "type": "string"
          },
          "actionId": {
            "type": "string"
          }
        },
        "required": []
      },
      "agentTool": false,
      "agentCallable": false,
      "visibility": [
        "owner"
      ],
      "idempotent": false,
      "policy": "allow"
    },
    {
      "name": "hosts",
      "description": "List configured remote Pi hosts and their credential status.",
      "output": {
        "type": "array",
        "items": {
          "type": "object",
          "required": [
            "slug",
            "name",
            "endpoint",
            "enabled",
            "tokenConfigured"
          ],
          "properties": {
            "slug": {
              "type": "string"
            },
            "name": {
              "type": "string"
            },
            "endpoint": {
              "type": "string"
            },
            "enabled": {
              "type": "boolean"
            },
            "tokenConfigured": {
              "type": "boolean"
            }
          },
          "additionalProperties": false
        }
      },
      "parameters": {
        "type": "object",
        "properties": {},
        "required": []
      },
      "agentTool": false,
      "visibility": [
        "owner"
      ],
      "idempotent": false,
      "readOnly": true,
      "policy": "allow"
    },
    {
      "name": "save-host",
      "description": "Create or update a remote Pi host configuration.",
      "output": {
        "type": "object",
        "required": [
          "slug",
          "name",
          "endpoint",
          "enabled",
          "tokenConfigured"
        ],
        "properties": {
          "slug": {
            "type": "string"
          },
          "name": {
            "type": "string"
          },
          "endpoint": {
            "type": "string"
          },
          "enabled": {
            "type": "boolean"
          },
          "tokenConfigured": {
            "type": "boolean"
          }
        },
        "additionalProperties": false
      },
      "parameters": {
        "type": "object",
        "properties": {
          "slug": {
            "type": "string"
          },
          "name": {
            "type": "string"
          },
          "endpoint": {
            "type": "string"
          },
          "enabled": {
            "type": "boolean"
          }
        },
        "required": [
          "slug",
          "name",
          "endpoint",
          "enabled"
        ]
      },
      "agentTool": false,
      "visibility": [
        "owner"
      ],
      "idempotent": false,
      "policy": "allow"
    },
    {
      "name": "remove-host",
      "description": "Remove a configured remote Pi host by slug.",
      "output": {
        "type": "object",
        "required": [
          "slug",
          "name",
          "endpoint",
          "enabled",
          "tokenConfigured"
        ],
        "properties": {
          "slug": {
            "type": "string"
          },
          "name": {
            "type": "string"
          },
          "endpoint": {
            "type": "string"
          },
          "enabled": {
            "type": "boolean"
          },
          "tokenConfigured": {
            "type": "boolean"
          }
        },
        "additionalProperties": false
      },
      "parameters": {
        "type": "object",
        "properties": {
          "slug": {
            "type": "string"
          }
        },
        "required": [
          "slug"
        ]
      },
      "agentTool": false,
      "visibility": [
        "owner"
      ],
      "idempotent": false,
      "policy": "allow"
    },
    {
      "name": "test-host",
      "description": "Check connectivity and Pi runtime health for a remote host.",
      "output": {
        "type": "object",
        "required": [
          "name",
          "supportsRunModel",
          "complete",
          "available",
          "sandboxed",
          "error"
        ],
        "properties": {
          "name": {
            "type": "string"
          },
          "supportsRunModel": {
            "type": "boolean"
          },
          "complete": {
            "type": "boolean"
          },
          "available": {
            "type": "boolean"
          },
          "sandboxed": {
            "type": "boolean"
          },
          "error": {
            "type": [
              "string",
              "null"
            ]
          }
        },
        "additionalProperties": false
      },
      "parameters": {
        "type": "object",
        "properties": {
          "slug": {
            "type": "string"
          }
        },
        "required": [
          "slug"
        ]
      },
      "agentTool": false,
      "visibility": [
        "owner"
      ],
      "idempotent": false,
      "readOnly": true,
      "policy": "allow"
    }
  ],
  "keepAlive": true,
  "register": true,
  "content": false,
  "uses": [
    "agent.register",
    "agent.prune",
    "runtime-callback.event",
    "runtime-callback.before-agent-start",
    "tool-delegation.invoke",
    "secrets.get"
  ],
  "admin": false,
  "packages": [],
  "secrets": [
    "remote_provider_tokens"
  ],
  "effects": [
    "network"
  ],
  "params": {},
  "data": {
    "schema": 1
  },
  "tests": [
    "material-test.ts"
  ],
  "metadata": {
    "schema": 1,
    "title": "Remote",
    "titleZh": "远程执行",
    "description": "通过远程 Chrona Provider daemon 使用 Pi 或 Codex。",
    "descriptionEn": "Use Pi or Codex through a remote Chrona provider daemon.",
    "category": "Providers",
    "categoryZh": "执行提供方",
    "icon": "server"
  }
};
