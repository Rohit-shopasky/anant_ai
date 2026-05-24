import { JsonController, Post, Body, BadRequestError, UseBefore, Req } from 'routing-controllers'
import { Authorize, CurrentHeader, CurrentUser } from '../decorators'
import { UserProfile } from '../typings'
import { HospitalRole } from './../config'
import { AuthMiddleware } from '../middlewares/AuthMiddleware'
import { getProperErrorMessage } from '../utils'
import { ChatKitOrchestratorService, upload, UploadService } from '../service'
import { get } from 'lodash'
import { Messages } from '../constants'
import { OpenAPI } from 'routing-controllers-openapi'

@JsonController('/chat')
export class ChatController {
  private chatKit = ChatKitOrchestratorService.Instance

  /**
   * Create new ChatKit session
   * Returns: { sessionId, clientSecret }
   */
  @Post('/session')
  @Authorize(HospitalRole)
  @OpenAPI({
    summary: 'Create a new chat session',
    tags: ['Chat'],
    description: 'Creates a new ChatKit session for the authenticated user. Returns a sessionId and clientSecret used for real-time chat communication. The authorization header is forwarded to the ChatKit service.',
    responses: {
      '200': {
        description: 'Chat session created successfully',
        content: {
          'application/json': {
            example: {
              sessionId: '669960860c8379e64aea586a',
              clientSecret: 'cs_session_abc123xyz',
            },
          },
        },
      },
      '401': { description: 'Unauthorized - invalid or missing JWT token' },
      '500': {
        description: 'Internal server error',
        content: {
          'application/json': {
            example: {
              success: false,
              message: 'Failed to create chat session',
            },
          },
        },
      },
    },
  })
  async createSession(@CurrentHeader() headers: any) {
    try {
      const authorization = get(headers, 'authorization')
      return await this.chatKit.createSession(authorization)
    } catch (error: any) {
      console.error('ChatController /session error:', error)
      return {
        success: false,
        message: getProperErrorMessage(error),
      }
    }
  }

  /**
   * Refresh ChatKit session
   * Expects: { sessionId }
   * Returns: { client_secret }
   */
  @Post('/session/refresh')
  @Authorize(HospitalRole)
  @OpenAPI({
    summary: 'Refresh an existing chat session',
    tags: ['Chat'],
    description: 'Refreshes an existing ChatKit session to extend its TTL. Returns a new client_secret for the session. The session must exist and not be expired.',
    requestBody: {
      content: {
        'application/json': {
          example: {
            sessionId: '669960860c8379e64aea586a',
          },
        },
      },
    },
    responses: {
      '200': {
        description: 'Session refreshed successfully',
        content: {
          'application/json': {
            example: {
              client_secret: 'cs_refreshed_def456uvw',
            },
          },
        },
      },
      '400': { description: 'Bad request - sessionId is required' },
      '401': { description: 'Unauthorized - invalid or missing JWT token' },
      '500': {
        description: 'Internal server error',
        content: {
          'application/json': {
            example: {
              success: false,
              message: 'Failed to refresh session',
            },
          },
        },
      },
    },
  })
  async refreshSession(@Body() body: { sessionId: string }) {
    if (!body.sessionId) throw new BadRequestError(Messages.CHAT.SESSION_ID_REQUIRED)

    try {
      return await this.chatKit.refreshSession(body.sessionId)
    } catch (error: any) {
      console.error('ChatController /session/refresh error:', error)
      return {
        success: false,
        message: getProperErrorMessage(error),
      }
    }
  }

  /**
   * Validate ChatKit session
   * Expects: { sessionId }
   * Returns: { valid: true/false }
   */
  @Post('/session/validate')
  @Authorize(HospitalRole)
  @OpenAPI({
    summary: 'Validate a chat session',
    tags: ['Chat'],
    description: 'Checks whether a given ChatKit session is still valid and active. Returns a boolean indicating session validity.',
    requestBody: {
      content: {
        'application/json': {
          example: {
            sessionId: '669960860c8379e64aea586a',
          },
        },
      },
    },
    responses: {
      '200': {
        description: 'Session validation result',
        content: {
          'application/json': {
            example: {
              success: true,
              valid: true,
            },
          },
        },
      },
      '400': { description: 'Bad request - sessionId is required' },
      '401': { description: 'Unauthorized - invalid or missing JWT token' },
      '500': {
        description: 'Internal server error',
        content: {
          'application/json': {
            example: {
              success: false,
              message: 'Session validation failed',
            },
          },
        },
      },
    },
  })
  async validateSession(@Body() body: { sessionId: string }) {
    if (!body.sessionId) throw new BadRequestError(Messages.CHAT.SESSION_ID_REQUIRED)

    try {
      const isValid = await this.chatKit.validateSession(body.sessionId)

      return {
        success: true,
        valid: isValid,
      }
    } catch (error: any) {
      console.error('ChatController /session/validate error:', error)
      return {
        success: false,
        message: getProperErrorMessage(error),
      }
    }
  }

  /**
   * Revoke ChatKit session
   * Expects: { sessionId }
   */
  @Post('/session/revoke')
  @Authorize(HospitalRole)
  @OpenAPI({
    summary: 'Revoke a chat session',
    tags: ['Chat'],
    description: 'Revokes and invalidates an existing ChatKit session. The session will no longer be usable for chat communication after revocation.',
    requestBody: {
      content: {
        'application/json': {
          example: {
            sessionId: '669960860c8379e64aea586a',
          },
        },
      },
    },
    responses: {
      '200': {
        description: 'Session revoked successfully',
        content: {
          'application/json': {
            example: {
              success: true,
              revoked: true,
            },
          },
        },
      },
      '400': { description: 'Bad request - sessionId is required' },
      '401': { description: 'Unauthorized - invalid or missing JWT token' },
      '500': {
        description: 'Internal server error',
        content: {
          'application/json': {
            example: {
              success: false,
              message: 'Failed to revoke session',
            },
          },
        },
      },
    },
  })
  async revokeSession(@Body() body: { sessionId: string }) {
    if (!body.sessionId) throw new BadRequestError(Messages.CHAT.SESSION_ID_REQUIRED)

    try {
      const revoked = await this.chatKit.revokeSession(body.sessionId)

      return {
        success: true,
        revoked,
      }
    } catch (error: any) {
      console.error('ChatController /session/revoke error:', error)
      return {
        success: false,
        message: getProperErrorMessage(error),
      }
    }
  }

  /**
   * File upload (unchanged from your original code)
   */
  @Post('/upload')
  @UseBefore(AuthMiddleware)
  @Authorize(HospitalRole)
  @UseBefore(upload.single('file'))
  @OpenAPI({
    summary: 'Upload a file',
    tags: ['Chat'],
    description: 'Uploads a file (e.g., medical report, image) to the system. The file is associated with the authenticated user\'s organization. Uses multipart/form-data with a single "file" field.',
    requestBody: {
      content: {
        'multipart/form-data': {
          schema: {
            type: 'object',
            properties: {
              file: { type: 'string', format: 'binary', description: 'The file to upload' },
            },
            required: ['file'],
          },
        },
      },
    },
    responses: {
      '200': {
        description: 'File uploaded successfully',
        content: {
          'application/json': {
            example: {
              success: true,
              message: {
                fileName: 'report.pdf',
                fileUrl: 'https://s3.amazonaws.com/bucket/reports/report.pdf',
              },
            },
          },
        },
      },
      '400': { description: 'Bad request - no file uploaded' },
      '401': { description: 'Unauthorized - invalid or missing JWT token' },
    },
  })
  async upload(@CurrentUser() userProfile: UserProfile, @Req() request: any) {
    if (!request.file) throw new BadRequestError(Messages.CHAT.NO_FILE_UPLOADED)

    const saved = await UploadService.saveReportFile(request.body, userProfile, request.file)

    return { success: true, message: saved }
  }
}
