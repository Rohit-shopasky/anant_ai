import { JsonController, Post, Body, Get } from 'routing-controllers'
import { ClientKeyService } from '../service'
import { Authorize, CurrentUser } from '../decorators'
import { Role, UserProfile } from '../typings'
import { RegisterClientKeyDto } from '../dto'
import { OpenAPI } from 'routing-controllers-openapi'

@JsonController('/clientKey')
export class ClientKeyController {
  private clientKeyService = ClientKeyService.Instance
  @Post()
  @Authorize([Role.SUPER_ADMIN, Role.ADMIN])
  @OpenAPI({
    summary: 'Register a new client key',
    tags: ['ClientKey'],
    description: 'Creates a new API client key (bot) for the organization. Returns the generated clientKey and clientSecret pair. Only SUPER_ADMIN and ADMIN roles can create keys.',
    requestBody: {
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/RegisterClientKeyDto' },
          example: {
            botName: 'WhatsApp Bot',
          },
        },
      },
    },
    responses: {
      '200': {
        description: 'Client key registered successfully',
        content: {
          'application/json': {
            example: {
              _id: '669960860c8379e64aea586a',
              botName: 'WhatsApp Bot',
              clientKey: 'ck_abc123def456',
              clientSecret: 'cs_xyz789ghi012',
              orgId: '669960860c8379e64aea586b',
              isActive: true,
              createdAt: '2026-04-04T10:00:00.000Z',
            },
          },
        },
      },
      '400': { description: 'Validation error - botName is required' },
      '401': { description: 'Unauthorized - invalid or missing JWT token' },
      '403': { description: 'Forbidden - insufficient role permissions' },
    },
  })
  async addClientData(@Body() body: RegisterClientKeyDto, @CurrentUser() userProfile: UserProfile) {
    const response = await this.clientKeyService.addClientData(body, userProfile)
    return response
  }

  @Get()
  @Authorize([Role.SUPER_ADMIN, Role.ADMIN])
  @OpenAPI({
    summary: 'List all client keys',
    tags: ['ClientKey'],
    description: 'Returns all registered API client keys for the current user\'s organization. Only SUPER_ADMIN and ADMIN roles can view keys.',
    responses: {
      '200': {
        description: 'List of client keys retrieved successfully',
        content: {
          'application/json': {
            example: [
              {
                _id: '669960860c8379e64aea586a',
                botName: 'WhatsApp Bot',
                clientKey: 'ck_abc123def456',
                orgId: '669960860c8379e64aea586b',
                isActive: true,
                createdAt: '2026-04-04T10:00:00.000Z',
              },
              {
                _id: '669960860c8379e64aea586c',
                botName: 'Instagram Bot',
                clientKey: 'ck_mno345pqr678',
                orgId: '669960860c8379e64aea586b',
                isActive: true,
                createdAt: '2026-04-03T08:30:00.000Z',
              },
            ],
          },
        },
      },
      '401': { description: 'Unauthorized - invalid or missing JWT token' },
      '403': { description: 'Forbidden - insufficient role permissions' },
    },
  })
  async getClientList(@CurrentUser() userProfile: UserProfile) {
    const response = await this.clientKeyService.getClientList(userProfile.orgId)
    return response
  }
}
